import { applyNativeTaskSnapshot } from "./native-tasks.js";
import { normalizeWorkflowDecisionCapability } from "./workflow-decision.js";
import { workflowDefinition, workflowReadModelView, workflowExecutionValueKey, workflowKvApplied, workflowKvRevisionKey, workflowOlderStart, workflowRunHistory, workflowRunRows, workflowShownExecution } from "./workflow-view.js";
import { workflowVisitValueText } from "./workflow-visit-io.js";
import {
    normalizeWorkflowInputPolicy, selectWorkflowInputCheck, selectWorkflowInputNote, WORKFLOW_INPUT_CHECKING_TEXT,
    workflowInputPolicyApplies, workflowViewProjectionFor,
} from "./workflow-projection.js";
import {
    workflowCommandNamesRun, workflowRunCommandAccepted, workflowRunCommandArgs, workflowRunCommandConfirm,
    workflowRunCommandFailure, workflowRunCommandNotice, workflowRunCommandWire,
    workflowAskParentSent, workflowHeldCallQuestion, workflowParentSessionId, workflowStepInputKey, workflowStepQuestion,
} from "./workflow-commands.js";
import { UI_COMMANDS, FOCUS_REGIONS, INSPECTOR_TABS, cycleValue } from "./commands.js";
import { BUDGET_SERIES_DAYS, BUDGET_SERIES_RANGES, CANVAS_SLOT_MAX, canvasKey as canvasPrefKey, canvasSlotOf, isCanvasSlot } from "./state.js";
import { parseAgentSourceLink } from "./repo-links.js";
import { randomUuid } from "./random-id.js";
import {
    IDENTITY_TOKEN_APPROVAL_EVENT, IDENTITY_TOKEN_APPROVAL_TITLE, IDENTITY_TOKEN_APPROVAL_WINDOW_MS,
    identityTokenApprovalFresh, identityTokenApprovalMessage, identityTokenQueueRequest, identityTokenServiceLabel, identityTokenSignInFailure, identityTokenRefusalText, sanitizeIdentityTokenApprovalEvent,
} from "./identity-token-prompt.js";
import { MOTD_REFRESH_MS, canReadMotd, motdPrincipal, duplicateMotdDraft, motdDraftWindow, createMotdDraft, motdLocalParts, isMotdMessage, motdRequestId } from "./motd.js";
import {
    appendEventToHistory,
    applyLiveTurnToHistory,
    buildHistoryModel,
    CHAT_HISTORY_EVENT_TYPES,
    clearLiveTurnFromHistory,
    DEFAULT_HISTORY_EVENT_LIMIT,
    getNextHistoryEventLimit,
    insertOvertakenEvents,
    mergeHistoryEvents,
    parseAskedAndAnsweredExchange,
} from "./history.js";
import { applySessionUsageEvent, cloneContextUsageSnapshot } from "./context-usage.js";
import { validateCanvasAction, formatCanvasActionPrompt, createCanvasActionLimiter, positiveEventSeq } from "./canvas-actions.js";
import { shouldKeepSessionWarning } from "./session-errors.js";
import { formatFifoOverflowItemNotice, normalizeFifoOverflowData } from "./fifo-overflow.js";
import {
    formatToolsSandboxRefusal,
    formatToolsSandboxWorkspace,
    isToolsSandboxRefusalCode,
    readySandboxTab,
    dialogSandbox,
    sandboxTabBlock,
    sandboxTabWhenOff,
    selectedSandboxChoice,
    TOOLS_SANDBOX_FEATURE,
} from "./tools-sandbox.js";
import {
    computeLegacyLayout,
    getBaseSessionPaneHeight,
    getFocusLeftTarget,
    getFocusOrderForLayout,
    getMaxSessionPaneHeight,
    getFocusRightTarget,
    getPromptInputRows,
    MIN_SESSION_PANE_HEIGHT,
    MIN_CHAT_PANE_HEIGHT,
    MIN_ACTIVITY_PANE_HEIGHT,
    MIN_INSPECTOR_PANE_HEIGHT,
    DEFAULT_ACTIVITY_PANE_RATIO,
    DEFAULT_LEFT_PANE_RATIO,
    COLLAPSE_RIGHT_THRESHOLD,
    normalizeFocusRegion,
} from "./layout.js";
import { artifactUri, parseTerminalMarkupRuns } from "./formatting.js";
import {
    selectActiveArtifactLinks,
    selectActiveHttpLinks,
    selectActivityPane,
    selectLiveActivityLines,
    selectChatLines,
    selectFileBrowserItems,
    selectChatOrderedArtifactIds,
    selectSessionToolsSandbox,
    selectFileSessionIdsForScope,
    selectFilesScope,
    selectFilesView,
    selectInspector,
    selectOutboxOverlayLines,
    selectAdminConsole,
    selectSessionRows,
    selectSelectedFileBrowserItem,
    selectSteerAction,
    selectPromptUploadInFlight,
    COMPOSER_UPLOAD_INTENT_SESSION_ID,
    selectTurnControlView,
    canConvertQueuedItem,
    formatConvertNotice,
    selectVisibleSessionRows,
    sessionListHighlightedId,
} from "./selectors.js";
import { findArtifactEntry, normalizeArtifactEntries } from "./state.js";
import { isOwnerOnlyArtifact, isReservedCanvasArtifact } from "pilotswarm-sdk/api";
import { isTerminatedRowId, isVirtualSessionRowId, terminatedRowParentId } from "./terminated-group.js";
import {
    selectWorkflowTabContext, workflowActiveChildIds, workflowAttentionChildIds, workflowChildModel, workflowDefinitionName, workflowDefinitionsOf, workflowHighlightedSessionId, workflowNumberOf, workflowOwnerId,
    workflowPaneTarget, workflowRowTitle, workflowSelectionTarget, workflowStartAnotherText, workflowStateOf,
} from "./workflow-owner.js";
import { sessionDefinitionFailure, sessionDefinitionReadKey } from "./workflow-session-definitions.js";
import { workflowRerunPlanQuery, workflowRerunStartProblems } from "./workflow-rerun.js";
import { fromStep, stepBefore } from "./session-steps.js";
import { getTheme, listThemes } from "./themes/index.js";
import { identityRefusalText, pickConnectedSessionRow, sessionSharingState, sharingDisabledDecision, SHARING_DISABLED_BY_IDENTITY_POLICY,
    IDENTITY_TOOL_CALLS_TAB, IDENTITY_TOOL_CALLS_LOAD_FAILED, identityToolCallsTabVisible, pickIdentityToolCallRow,
    normalizeBindableIdentities, identityOptionsForSelection, sessionBoundToNonDefaultIdentity,
    bindableIdentitiesOf, defaultBindableIdentityId, identityPickerView, initialIdentityId } from "./identity-ui.js";

/** The owner's approval queue is read on its own timer, never behind the session catalog read. */
const IDENTITY_APPROVAL_POLL_MS = 4000;
export const IDENTITY_TOKEN_EXPIRED_STATUS = "Expired — the agent will ask again. The sign-in request expired before you answered, so the call did not run and nothing was sent. Open the session and click \"Retry and ask me\", or send it any message.";
/** Submit refusals that a fresh Allow can fix; any other refusal means the request is closed for good. */
const IDENTITY_TOKEN_RETRYABLE_CODES = new Set(["IDENTITY_TOKEN_INVALID", "INTERNAL_ERROR", "IDENTITY_TOKEN_STORE_UNAVAILABLE", "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE"]);
/** Sign-in library codes for a pop-up the browser blocked or the owner closed: the owner can click Allow again. */
const IDENTITY_TOKEN_POPUP_CODES = new Set(["popup_window_error", "empty_window_error", "user_cancelled", "monitor_window_timeout", "interaction_in_progress", "block_nested_popups"]);
const IDENTITY_TOKEN_POPUP_BLOCKED_TEXT = "The sign-in pop-up was blocked or closed. Allow pop-ups for this site, then click Allow again, or Deny.";
/** The wake sent by "Retry and ask me". It carries nothing from the expired request: the session asks again from scratch. */
export const IDENTITY_WAKE_PROMPT = "Please retry the last step that needed my sign-in, and ask me to approve it again.";

/** A queued token request is live until its answer window ends; one without an end time stays until the server drops it. */
function identityTokenRequestLive(request, now = Date.now()) {
    const expiresAt = Number(request?.expiresAt);
    return !(Number.isFinite(expiresAt) && expiresAt > 0) || expiresAt > now;
}

/** The ToolsSandbox admin operations load with the admin pane, not with the portal's startup code. */
const loadToolsSandboxAdmin = () => import("./tools-sandbox-admin.js");

function defaultSandboxRefused(options, error) {
    return !options.toolsSandbox && ["SANDBOX_DELETED", "PROFILE_UNAVAILABLE"].includes(error?.code);
}

function supersedePreviewReads(previewReads, sessionId = null, filename = null) {
    if (!previewReads || previewReads.size === 0) return;
    if (sessionId == null) {
        for (const reads of previewReads.values()) {
            for (const read of reads) read.superseded = true;
        }
        previewReads.clear();
        return;
    }
    if (filename != null) {
        const key = `${sessionId}\u0000${filename}`;
        const reads = previewReads.get(key);
        if (reads) {
            for (const read of reads) read.superseded = true;
            previewReads.delete(key);
        }
        return;
    }
    const prefix = `${sessionId}\u0000`;
    for (const [key, reads] of previewReads) {
        if (!key.startsWith(prefix)) continue;
        for (const read of reads) read.superseded = true;
        previewReads.delete(key);
    }
}

function preserveNativeTaskProgress(history, current, sessionId) {
    const retained = current?.nativeTaskSnapshot;
    if (!retained?.ownerId) return history;
    // Replay has reconstructed task rows from durable events. Reapply the
    // latest live projection even when a paging rebuild carried its old
    // metadata through; individual task revision/terminal guards still let
    // newer durable truth win and prevent another owner from taking a row.
    return applyNativeTaskSnapshot({ ...history, nativeTaskSnapshot: undefined }, {
        version: 1,
        ...retained,
        tasks: (current.chat || [])
            .filter(item => item.kind === "native-task-group")
            .flatMap(group => group.tasks)
            .filter(task => task.ownerId === retained.ownerId),
    }, { sessionId, seq: retained.liveSeq });
}

/** The window with the events of a server read that a later live event overtook. */
function withOvertakenEvents(history, events, sessionId) {
    const complete = insertOvertakenEvents(history, events);
    return complete === history ? history : preserveNativeTaskProgress(complete, history, sessionId);
}

/**
 * The copy selector for a package LIST row: which same-named copy it is.
 * Scope shadowing means one name can be a shared package AND a user copy at
 * once; the row's scope (+ owner, for admins looking at someone else's user
 * copy) is what disambiguates every read and action on it.
 */
export function packageRowSelector(row) {
    if (!row) return null;
    return {
        ...(row.scope === "shared" || row.scope === "user" ? { scope: row.scope } : {}),
        ...(row.scope === "user" && row.owner?.provider && row.owner?.subject
            ? { owner: { provider: row.owner.provider, subject: row.owner.subject } }
            : {}),
    };
}

const ORCHESTRATION_STATS_REFRESH_MS = 20_000;
const SESSION_STATS_REFRESH_MS = 20_000;
const FLEET_STATS_REFRESH_MS = 30_000;
const FLEET_STATS_DEFAULT_WINDOW_DAYS = 30;
const SESSION_REFRESH_FAILED_STATUS = "Session refresh failed";
const AUTO_HISTORY_SCROLL_PAGE_COUNT = 3;
const SESSION_REFRESH_PAGE_LIMIT = 200;
// A queued outbox item still waiting for its receipt after this long gets one
// re-read of the session's latest receipts (by exact client message id).
const OUTBOX_RECHECK_MS = 10_000;
const OUTBOX_RECHECK_LIMIT = 50;
const OUTBOX_RECEIPT_EVENT_TYPES = ["user.message", "system.message", "pending_messages.cancelled"];
// Pages of 200 events read to reach a receipt or to catch up with a silent
// stream, before the history is loaded again.
const CATCH_UP_SYNC_PAGES = 5;
// An open live stream that delivered nothing for this long may be stalled: the
// socket still reports OPEN, and the client has no heartbeat.
const LIVE_STREAM_SILENT_MS = 10_000;
// Outbox phases of a prompt that waits for its turn. A page that starts again
// shows them again (sentPrompts).
const WAITING_PROMPT_PHASES = new Set(["pending", "queued", "cancelling", "steering"]);
const FULLSCREENABLE_PANES = new Set([
    FOCUS_REGIONS.SESSIONS,
    FOCUS_REGIONS.CHAT,
    FOCUS_REGIONS.INSPECTOR,
    FOCUS_REGIONS.ACTIVITY,
]);

function sessionGroupToRow(group) {
    if (!group?.groupId) return null;
    const latestSummaryUpdatedAt = group.latestSummaryUpdatedAt
        ? new Date(group.latestSummaryUpdatedAt).getTime()
        : null;
    const memberCount = group.memberCount ?? 0;
    return {
        sessionId: `group:${group.groupId}`,
        groupId: group.groupId,
        isGroup: true,
        title: group.title || group.groupId,
        status: "group",
        description: group.description ?? null,
        owner: group.owner ?? null,
        shortSummary: `${memberCount} grouped session${memberCount === 1 ? "" : "s"}`,
        summaryUpdatedAt: Number.isFinite(latestSummaryUpdatedAt) ? latestSummaryUpdatedAt : null,
        latestSummaryUpdatedAt: Number.isFinite(latestSummaryUpdatedAt) ? latestSummaryUpdatedAt : null,
        memberCount,
        runningCount: group.runningCount ?? 0,
        waitingCount: group.waitingCount ?? 0,
        completedCount: group.completedCount ?? 0,
        failedCount: group.failedCount ?? 0,
        cancelledCount: group.cancelledCount ?? 0,
        createdAt: group.createdAt ? new Date(group.createdAt).getTime() : 0,
        updatedAt: group.updatedAt ? new Date(group.updatedAt).getTime() : Date.now(),
    };
}

/** A created session as the create answered it, with the identity the request named when the answer leaves it out. */
function withRequestedIdentity(created, requestOptions) {
    if (!created?.sessionId) return created;
    let next = created;
    if (requestOptions?.identityMode === "user" && next.identityMode == null) next = { ...next, identityMode: "user" };
    if (typeof requestOptions?.identityId === "string" && requestOptions.identityId && next.identityId == null) {
        next = { ...next, identityId: requestOptions.identityId };
    }
    return next;
}

function normalizeSessionListRow(session) {
    if (!session?.sessionId) return session;
    if (session.isGroup) return session;
    return {
        ...session,
        // The wire DTO carries the viewer-private placement as viewerGroupId;
        // the local groupId field is what the tree/selectors key off.
        groupId: session.viewerGroupId ?? null,
        parentSessionId: session.parentSessionId ?? null,
    };
}

function sessionGroupIdFromRowId(sessionId) {
    return String(sessionId || "").startsWith("group:") ? String(sessionId).slice("group:".length) : null;
}

// A folder's row id ("group:<uuid>") is a CLIENT-SIDE row, not a session. Feed
// one to a per-session endpoint and the server correctly answers 404 — which
// the data loops read as "this session was deleted" and evict the row. The
// folder then vanished a few ms after every refresh re-added it, and its
// members reflowed under the folder above. Every per-session path must skip
// these ids.
function isSessionGroupRowId(sessionId) {
    return sessionGroupIdFromRowId(sessionId) !== null;
}

// Plan 3 (R4, R11): the session-row commands a Terminated row refuses while it is the selected row.
const TERMINATED_ROW_REFUSED_COMMANDS = new Set([
    UI_COMMANDS.OPEN_RENAME_SESSION,
    UI_COMMANDS.CYCLE_SESSION_VISIBILITY,
    UI_COMMANDS.OPEN_SHARE_SESSION,
    UI_COMMANDS.OPEN_TERMINATE_PICKER,
    UI_COMMANDS.OPEN_MOVE_TO_GROUP,
    UI_COMMANDS.CANCEL_SESSION,
    UI_COMMANDS.DONE_SESSION,
    UI_COMMANDS.DELETE_SESSION,
    UI_COMMANDS.REGENERATE_SESSION,
    UI_COMMANDS.PIN_SESSION,
    UI_COMMANDS.TOGGLE_SESSION_SELECTION,
]);
const TERMINATED_ROW_COMMAND_NOTE = "Terminated is a group of finished sessions, not a session. Open it and choose one.";

// Per-row placement skip reasons ('system', 'not_found') folded into a short
// status-bar suffix, e.g. "2 system, 1 not found".
function summarizePlacementSkips(rows) {
    const counts = new Map();
    for (const row of rows || []) {
        const label = row?.reason === "system" ? "system" : "not found";
        counts.set(label, (counts.get(label) || 0) + 1);
    }
    return [...counts.entries()].map(([label, count]) => `${count} ${label}`).join(", ");
}

// Deep-link load failures split into two renderable kinds: a definitive
// not-found/no-access answer from the server (the API deliberately returns
// identical shapes for unknown vs unshared sessions), and everything else —
// network/server faults — which stays retryable.
function classifyNavigationLoadError(error) {
    const status = Number(error?.status);
    const code = String(error?.code || "").toUpperCase();
    if (status === 404 || status === 403 || code === "NOT_FOUND" || code === "FORBIDDEN") {
        return "not_found";
    }
    return "network";
}

// A 404/NOT_FOUND on a per-session data loop is TERMINAL: the session was
// deleted or no longer accessible. A permission denial must clear retained
// content; network/server failures remain retryable.
function isSessionGoneError(error) {
    const status = Number(error?.status);
    const code = String(error?.code || "").toUpperCase();
    return status === 404 || status === 403 || code === "NOT_FOUND" || code === "FORBIDDEN";
}

function parseTimestampMs(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
}

function sessionUpdatedAtMs(session) {
    if (!session || typeof session !== "object") return 0;
    return Math.max(
        parseTimestampMs(session.updatedAt),
        parseTimestampMs(session.deletedAt),
        parseTimestampMs(session.lastActiveAt),
    );
}

const ACTIVE_DETAIL_SYNC_STATUSES = new Set(["running", "pending", "waiting", "awaiting_children"]);

async function loadSessionCatalogPages(transport, systemFilter, options = {}) {
    if (typeof transport.listSessionsPage !== "function") {
        return transport.listSessions();
    }

    const sessions = [];
    let cursor = options.startCursor ?? null;
    const seenCursors = new Set();
    if (cursor) {
        seenCursors.add(`${Number(cursor.updatedAt)}\0${String(cursor.sessionId || "")}`);
    }
    for (;;) {
        const page = await transport.listSessionsPage({
            limit: SESSION_REFRESH_PAGE_LIMIT,
            cursor,
            systemFilter,
            viewerOnly: true,
            ...(options.includeDeleted ? { includeDeleted: true } : {}),
            ...(options.updatedAfter != null ? { updatedAfter: options.updatedAfter } : {}),
        });
        const pageSessions = Array.isArray(page?.sessions) ? page.sessions : [];
        sessions.push(...pageSessions);
        if (!page?.hasMore) break;
        if (!page?.nextCursor) {
            throw new Error("Session catalog page reported more rows without a next cursor");
        }
        const cursorKey = `${Number(page.nextCursor.updatedAt)}\0${String(page.nextCursor.sessionId || "")}`;
        if (seenCursors.has(cursorKey)) {
            throw new Error("Session catalog page repeated its next cursor");
        }
        seenCursors.add(cursorKey);
        cursor = page.nextCursor;
    }
    return sessions;
}

function dedupeCatalogRows(rows) {
    const byId = new Set();
    return rows.filter((session) => {
        const sessionId = String(session?.sessionId || "");
        if (!sessionId || byId.has(sessionId)) return false;
        byId.add(sessionId);
        return true;
    });
}

async function loadSessionCatalogPageOne(transport) {
    const [onlyPage, excludePage] = await Promise.all([
        transport.listSessionsPage({
            limit: SESSION_REFRESH_PAGE_LIMIT,
            cursor: null,
            systemFilter: "only",
            viewerOnly: true,
        }),
        transport.listSessionsPage({
            limit: SESSION_REFRESH_PAGE_LIMIT,
            cursor: null,
            systemFilter: "exclude",
            viewerOnly: true,
        }),
    ]);
    if ((onlyPage?.hasMore && !onlyPage?.nextCursor) || (excludePage?.hasMore && !excludePage?.nextCursor)) {
        throw new Error("Session catalog page reported more rows without a next cursor");
    }
    const onlySessions = Array.isArray(onlyPage?.sessions) ? onlyPage.sessions : [];
    const excludeSessions = Array.isArray(excludePage?.sessions) ? excludePage.sessions : [];
    return {
        onlySessions,
        excludeSessions,
        sessions: dedupeCatalogRows([...onlySessions, ...excludeSessions]),
        hasMoreOnly: Boolean(onlyPage?.hasMore),
        nextCursorOnly: onlyPage?.nextCursor || null,
        hasMoreExclude: Boolean(excludePage?.hasMore),
        nextCursorExclude: excludePage?.nextCursor || null,
    };
}

async function loadSessionCatalog(transport, options = {}) {
    if (typeof transport.listSessionsPage !== "function") {
        return transport.listSessions();
    }

    // System roots must not depend on where they happen to fall in the main
    // catalog's recency order. Fetch both server-filtered streams
    // independently, then combine them without changing either stream's
    // order. Every page still goes through the transport's viewer-scoped API.
    const [systemSessions, regularSessions] = await Promise.all([
        loadSessionCatalogPages(transport, "only", options),
        loadSessionCatalogPages(transport, "exclude", options),
    ]);
    return dedupeCatalogRows([...systemSessions, ...regularSessions]);
}

function groupModelsByProvider(models = []) {
    const groups = [];
    const byProvider = new Map();

    for (const model of models) {
        const providerId = model?.providerId || "models";
        let group = byProvider.get(providerId);
        if (!group) {
            group = {
                providerId,
                providerType: model?.providerType || "provider",
                models: [],
            };
            byProvider.set(providerId, group);
            groups.push(group);
        }
        group.models.push(model);
    }

    return groups;
}

/** The question before a provider delete: what will happen to the sessions that use it. */
export function providerDeleteConfirmText(name) {
    return `Delete ${name}? Sessions that use it will move to their default model. `
        + "A session without a usable default will wait until you switch its model.";
}

/** The status line after a provider delete: what happened to the sessions that used it. */
function providerDeletedStatusText(name, result) {
    const moved = Number(result?.movedSessions ?? 0);
    const waiting = Number(result?.waitingSessions ?? 0);
    const parts = [`Deleted ${name}.`];
    if (moved > 0) parts.push(`${moved} ${moved === 1 ? "session" : "sessions"} moved to the default model.`);
    if (waiting > 0) {
        parts.push(`${waiting} ${waiting === 1 ? "session has" : "sessions have"} no usable default model and `
            + `${waiting === 1 ? "waits" : "wait"} for a provider named ${name}.`);
    }
    return parts.join(" ");
}

/**
 * Where the model picker lands.
 *
 * Never on a model that cannot run: when the preferred one (usually the
 * default) is blocked, land on the first usable model instead, so the very
 * first Enter does something.
 */
function pickerSelectedIndex(items, preferredModel) {
    let index = items.findIndex((item) => item.qualifiedName === preferredModel && !item.disabled);
    if (index < 0) index = items.findIndex((item) => !item.disabled);
    return index < 0 ? 0 : index;
}

function normalizeReasoningEfforts(values) {
    if (!Array.isArray(values)) return [];
    const out = [];
    for (const raw of values) {
        const value = String(raw || "").trim().toLowerCase();
        if (!value || out.includes(value)) continue;
        out.push(value);
    }
    return out;
}

function resolveDefaultReasoningEffort(model) {
    const supported = normalizeReasoningEfforts(model?.supportedReasoningEfforts);
    if (supported.length === 0) return null;
    const candidate = String(model?.defaultReasoningEffort || "").trim().toLowerCase();
    if (candidate && supported.includes(candidate)) return candidate;
    if (supported.includes("medium")) return "medium";
    return supported[0] || null;
}

function normalizeContextTiers(values) {
    if (!Array.isArray(values)) return [];
    const out = [];
    for (const raw of values) {
        const value = String(raw || "").trim().toLowerCase();
        if (!value || out.includes(value)) continue;
        if (value !== "default" && value !== "long_context") continue;
        out.push(value);
    }
    return out;
}

function resolveDefaultContextTier(model) {
    const supported = normalizeContextTiers(model?.supportedContextTiers);
    if (supported.length === 0) return null;
    const candidate = String(model?.defaultContextTier || "").trim().toLowerCase();
    if (candidate && supported.includes(candidate)) return candidate;
    // Default to the smaller window.
    if (supported.includes("default")) return "default";
    return supported[0] || null;
}

const CONTEXT_TIER_LABELS = {
    default: "Default (smaller window)",
    long_context: "Long context (larger window, higher cost)",
};

function formatContextWindowSize(value) {
    const tokens = Number(value);
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return null;
    if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
    if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
    return tokens.toLocaleString("en-US");
}

function formatContextTierLabel(tier, tokenLimit) {
    const size = formatContextWindowSize(tokenLimit);
    if (!size) return CONTEXT_TIER_LABELS[tier] || tier;
    return tier === "long_context"
        ? `Long context (${size} tokens, higher cost)`
        : `Default (${size} tokens)`;
}

function extractSessionModelFromEvents(events = []) {
    // Only explicit model-change events may update the session's model.
    // Deriving it from any event that happens to carry a `model` field lets
    // transient payloads (e.g. sub-activities reporting the default model)
    // flap the row between the configured model and the default, with the
    // periodic list/detail syncs flipping it back. The CMS session row is the
    // source of truth; session.model_changed is the only event that alters it.
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.eventType !== "session.model_changed") continue;
        const data = event?.data;
        if (!data || typeof data !== "object") continue;
        const model = typeof data.newModel === "string" && data.newModel
            ? data.newModel
            : (typeof data.model === "string" && data.model ? data.model : undefined);
        if (!model) continue;
        return {
            model,
            // newReasoningEffort travels with the switch; null means cleared.
            ...(typeof data.newReasoningEffort === "string" || data.newReasoningEffort === null
                ? { reasoningEffort: data.newReasoningEffort }
                : {}),
        };
    }
    return undefined;
}

function extractSessionModelFromEvent(event) {
    return extractSessionModelFromEvents([event]);
}

function extractSessionContextUsageFromEvents(initialContextUsage, events = []) {
    let current = cloneContextUsageSnapshot(initialContextUsage);
    for (const event of events) {
        const next = applySessionUsageEvent(current, event?.eventType, event?.data, {
            timestamp: event?.createdAt,
        });
        if (next) current = next;
    }
    return current;
}

function areStructuredValuesEqual(left, right) {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (!areStructuredValuesEqual(left[index], right[index])) return false;
        }
        return true;
    }
    if (!left || !right || typeof left !== "object" || typeof right !== "object") {
        return false;
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!areStructuredValuesEqual(left[key], right[key])) return false;
    }
    return true;
}

function timestampMs(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (value instanceof Date) return value.getTime();
    const parsed = Date.parse(value || "");
    return Number.isFinite(parsed) ? parsed : 0;
}

function isSameOrOlderSessionUpdate(previousSession, nextSession) {
    // Detail patch construction must use the same ordering as the reducer.
    // Client event timestamps can exceed the server's next status write.
    const version = (value) => {
        if (value == null || value === "" || typeof value === "boolean") return null;
        const number = Number(value);
        return Number.isSafeInteger(number) && number > 0 ? number : null;
    };
    const previousVersion = version(previousSession?.statusVersion);
    const nextVersion = version(nextSession?.statusVersion);
    if (previousVersion != null && nextVersion != null) return nextVersion <= previousVersion;
    const previousUpdatedAt = timestampMs(previousSession?.updatedAt);
    const nextUpdatedAt = timestampMs(nextSession?.updatedAt);
    return previousUpdatedAt > 0 && nextUpdatedAt > 0 && nextUpdatedAt <= previousUpdatedAt;
}

function isIdleLikeSessionStatus(status) {
    return !status || status === "idle" || status === "unknown" || status === "pending";
}

function shouldPreserveStaleWaitingVisual(previousSession, nextSession) {
    return previousSession?.status === "waiting"
        && typeof previousSession?.waitReason === "string"
        && previousSession.waitReason.trim().length > 0
        && (nextSession?.waitReason === undefined || nextSession?.waitReason === null)
        && isIdleLikeSessionStatus(nextSession?.status)
        && isSameOrOlderSessionUpdate(previousSession, nextSession);
}

function shouldPreserveStaleCronVisual(previousSession, nextSession) {
    return previousSession?.cronActive === true
        && nextSession?.cronActive !== true
        && !isTerminalSessionStatus(nextSession?.status)
        && !isTerminalOrchestrationStatus(nextSession?.orchestrationStatus)
        && isSameOrOlderSessionUpdate(previousSession, nextSession);
}

const STEERING_FEATURE_KEY = "sessions.steering";
const STEERING_FEATURE_REFRESH_MS = 30_000;
const TURN_CONTROL_NOTICE_MS = 8_000;
const FALLBACK_DISPATCH_PASS_LIMIT = 20;
const noticeKey = (kind) => (kind === "stop" ? "stopNotice" : "steerNotice");
/**
 * Re-check UI-RC3-2: the next edit generation of a host variables form (its typing, a copied variable, Keep or Load). An
 * answer closes the form only at the generation it was sent from, so a newer edit that came back to the same text is kept.
 */
const workflowFormGeneration = (modal) => (Number.isSafeInteger(modal?.generation) ? modal.generation : 0) + 1;
// Events after which the running turn no longer accepts Stop/Steer controls.
const TURN_CONTROL_ELIGIBILITY_END_EVENTS = new Set([
    "session.turn_completed",
    "session.turn_stopped",
    "session.wait_started",
    "session.input_required_started",
]);
// Answers that are shown as a notice reason as they are.
const TURN_CONTROL_NOTICE_REASONS = new Set([
    "no_turn", "legacy_turn", "not_found", "too_many", "request_id_reused", "steering_disabled",
]);
const TURN_CONTROL_REFUSAL_TEXT = {
    not_found: "the session was not found",
    too_many: "too many open steers on this turn",
    request_id_reused: "the request id was already used for a different request",
    steering_disabled: "steering is not enabled for you",
};

/**
 * Classify a failed Stop/Steer call. A definite server answer ends the
 * request; anything else may have been recorded, so it is "unconfirmed" and
 * may be retried with the same request id.
 */
export function classifyTurnControlError(error) {
    const status = Number(error?.status ?? error?.statusCode);
    const code = String(error?.code || "");
    if (status === 403 || code === "FORBIDDEN") return "forbidden";
    if (status === 413 || code === "PAYLOAD_TOO_LARGE") return "too_long";
    if ([400, 401, 404, 409, 422].includes(status)
        || ["INVALID_REQUEST", "UNAUTHORIZED", "NOT_FOUND", "CONFLICT", "VALIDATION_FAILED"].includes(code)) {
        return "error";
    }
    return "unconfirmed";
}

function buildSessionMergePatch(previousSession, nextSession) {
    if (!nextSession?.sessionId) return null;

    const patch = { sessionId: nextSession.sessionId };
    let changed = false;
    for (const [key, value] of Object.entries(nextSession)) {
        if (key === "sessionId" || value === undefined) continue;
        if (areStructuredValuesEqual(previousSession?.[key], value)) continue;
        patch[key] = value;
        changed = true;
    }

    if (nextSession.pendingQuestion === undefined && previousSession?.pendingQuestion && nextSession.status !== "input_required"
        && !isSameOrOlderSessionUpdate(previousSession, nextSession)) {
        // Only a genuinely newer update may clear a pending question. A stale or
        // in-flight detail-sync that raced the input_required_started event (and
        // so still reports the pre-question status with no pendingQuestion) must
        // not wipe the question the user is looking at.
        patch.pendingQuestion = null;
        changed = true;
    }
    const preserveWaitingVisual = shouldPreserveStaleWaitingVisual(previousSession, nextSession);
    if (preserveWaitingVisual) {
        if (patch.status !== previousSession.status) {
            patch.status = previousSession.status;
            changed = true;
        }
        if (patch.waitReason !== previousSession.waitReason) {
            patch.waitReason = previousSession.waitReason;
            changed = true;
        }
    } else if (nextSession.waitReason === undefined && previousSession?.waitReason && nextSession.status !== "waiting" && nextSession.status !== "input_required") {
        patch.waitReason = null;
        changed = true;
    }
    if (shouldKeepSessionWarning(previousSession, nextSession)) {
        if (patch.error !== previousSession.error) {
            patch.error = previousSession.error;
            changed = true;
        }
    } else if (nextSession.error === undefined && previousSession?.error && nextSession.status !== "failed" && nextSession.status !== "error") {
        patch.error = null;
        changed = true;
    }
    if (nextSession.result === undefined && previousSession?.result && nextSession.status !== "completed") {
        patch.result = null;
        changed = true;
    }
    const preserveCronVisual = shouldPreserveStaleCronVisual(previousSession, nextSession);
    if (preserveCronVisual) {
        for (const key of ["cronActive", "cronKind", "cronInterval", "cronReason", "cronNextFireAt", "cronTimezone", "cronMaxFires", "cronFiresCompleted"]) {
            if (previousSession?.[key] == null) continue;
            if (areStructuredValuesEqual(patch[key], previousSession[key])) continue;
            patch[key] = previousSession[key];
            changed = true;
        }
    } else if (nextSession.cronActive !== true) {
        if (previousSession?.cronReason) {
            patch.cronReason = null;
            changed = true;
        }
        for (const key of ["cronKind", "cronNextFireAt", "cronTimezone", "cronMaxFires", "cronFiresCompleted"]) {
            if (previousSession?.[key] != null && nextSession[key] === undefined) {
                patch[key] = null;
                changed = true;
            }
        }
        if (previousSession?.cronInterval != null && nextSession.cronInterval === undefined) {
            patch.cronInterval = null;
            changed = true;
        }
    }

    const terminalSession = isTerminalSessionStatus(nextSession.status) || isTerminalOrchestrationStatus(nextSession.orchestrationStatus);
    if (
        terminalSession
        && previousSession?.contextUsage?.compaction?.state === "running"
        && nextSession.contextUsage === undefined
    ) {
        const nextContextUsage = { ...previousSession.contextUsage };
        delete nextContextUsage.compaction;
        patch.contextUsage = Object.keys(nextContextUsage).length > 0 ? nextContextUsage : null;
        changed = true;
    }

    // Ordering metadata is required even when unchanged. A conflicting status
    // at the same version must not masquerade as an unversioned live event.
    if (changed) {
        for (const key of ["statusVersion", "updatedAt"]) {
            if (nextSession[key] !== undefined) patch[key] = nextSession[key];
        }
    }
    return changed ? patch : null;
}

function normalizeOutboxPromptText(text) {
    return String(text || "").replace(/\r\n/g, "\n").trim();
}

function isTerminalOrchestrationStatus(status) {
    return status === "Completed" || status === "Failed" || status === "Terminated";
}

function isTerminalSessionStatus(status) {
    return status === "completed" || status === "failed" || status === "cancelled";
}

function isTerminalSendError(error) {
    const message = String(error?.message || error || "");
    return /instance is terminal|terminal orchestration|cannot accept new messages/i.test(message);
}

function appendSyntheticChatMessage(history, message) {
    return {
        ...(history || {}),
        chat: [
            ...((history && Array.isArray(history.chat)) ? history.chat : []),
            message,
        ],
    };
}

function formatTerminalReferenceLine(label, value) {
    return `- ${label}: ${value}`;
}

function buildTerminalSendRejectedMessage(session, error) {
    const shortSessionId = String(session?.sessionId || "unknown").slice(0, 8);
    const orchestrationStatus = String(session?.orchestrationStatus || "Unknown");
    const sessionStatus = String(session?.status || "unknown");
    const parentSessionId = session?.parentSessionId ? String(session.parentSessionId).slice(0, 8) : "root";
    const cronSummary = session?.cronActive === true || typeof session?.cronInterval === "number"
        ? session?.cronKind === "wall-clock"
            ? `active wall-clock${typeof session?.cronNextFireAt === "number" ? ` (next ${new Date(session.cronNextFireAt).toISOString()})` : ""}`
            : `active${typeof session?.cronInterval === "number" ? ` (${session.cronInterval}s)` : ""}`
        : "inactive";
    const body = [
        `Cannot send a new message because session ${shortSessionId} is attached to a terminal orchestration instance.`,
        "",
        "Reference:",
        formatTerminalReferenceLine("Session status", sessionStatus),
        formatTerminalReferenceLine("Orchestration status", orchestrationStatus),
        formatTerminalReferenceLine("Parent session", parentSessionId),
        formatTerminalReferenceLine("Cron", cronSummary),
    ];

    if (typeof session?.waitReason === "string" && session.waitReason.trim()) {
        body.push(formatTerminalReferenceLine("Wait reason", session.waitReason.trim()));
    }
    if (typeof session?.error === "string" && session.error.trim()) {
        body.push(formatTerminalReferenceLine("Error", session.error.trim().split("\n")[0]));
    } else if (error?.message) {
        body.push(formatTerminalReferenceLine("Reject reason", String(error.message).trim()));
    }
    if (typeof session?.result === "string" && session.result.trim()) {
        body.push(formatTerminalReferenceLine("Result", "completed response available"));
    }

    body.push("", "Create a new session to continue.");

    return {
        id: `send-error:${session?.sessionId || "unknown"}:${Date.now()}`,
        role: "system",
        text: body.join("\n"),
        time: "",
        createdAt: Date.now(),
        cardTitle: "Error",
        cardTitleColor: "red",
        cardBorderColor: "red",
    };
}

function shortSessionIdValue(sessionId) {
    return String(sessionId || "").slice(0, 8);
}

function ownerKeyForPrincipal(principal) {
    const provider = String(principal?.provider || "").trim();
    const subject = String(principal?.subject || "").trim();
    return provider && subject ? `${provider}\u0001${subject}` : null;
}

function ownerDisplayName(owner, fallback = "unknown user") {
    return String(owner?.displayName || owner?.email || "").trim() || fallback;
}

// Owner key of the first-class System user. System-agent children inherit this
// owner; they belong to the static "System" filter entry, so we never mint a
// second, duplicate "System" owner bucket for them. Computed via the join
// helper so it stays byte-identical to real owner keys.
const SYSTEM_OWNER_KEY = ownerKeyForPrincipal({ provider: "system", subject: "system" });

function buildSessionOwnerFilterItems(state) {
    const principal = state.auth?.principal || null;
    const principalKey = ownerKeyForPrincipal(principal);
    const items = [
        {
            id: "all",
            kind: "all",
            label: "All",
            description: "Every session you can see — your own, ones shared with you, and system sessions.",
        },
        {
            id: "system",
            kind: "system",
            label: "System",
            description: "Show sessions created by system agents.",
        },
        {
            id: "unowned",
            kind: "unowned",
            label: "Unowned",
            description: "Show non-system sessions that do not have an owner link.",
        },
    ];

    if (principalKey) {
        const label = ownerDisplayName(principal, "current user");
        items.push({
            id: "me",
            kind: "me",
            label: `Me (${label})`,
            ownerKey: principalKey,
            description: "Show sessions owned by the authenticated user currently signed in.",
        });
        items.push({
            id: "shared",
            kind: "shared",
            label: "Shared with me",
            description: "Show sessions other users have shared with you.",
        });
    }

    const ownersByKey = new Map();
    for (const session of Object.values(state.sessions?.byId || {})) {
        const owner = session?.owner;
        const key = ownerKeyForPrincipal(owner);
        // Skip the current user (covered by "Me") and the System user (covered
        // by the static "System" entry — never a duplicate owner bucket).
        if (!key || key === principalKey || key === SYSTEM_OWNER_KEY || ownersByKey.has(key)) continue;
        ownersByKey.set(key, owner);
    }

    for (const [ownerKey, owner] of [...ownersByKey.entries()].sort((a, b) => (
        ownerDisplayName(a[1]).localeCompare(ownerDisplayName(b[1]))
    ))) {
        const label = ownerDisplayName(owner);
        const email = String(owner?.email || "").trim();
        items.push({
            id: `owner:${ownerKey}`,
            kind: "owner",
            ownerKey,
            label: email && email !== label ? `${label} <${email}>` : label,
            description: "Show sessions owned by this user.",
        });
    }

    return items;
}

export function defaultOwnerFilterForPrincipal(principal) {
    return ownerKeyForPrincipal(principal)
        ? {
            all: false,
            includeSystem: true,
            includeUnowned: false,
            includeMe: true,
            includeShared: true,
            ownerKeys: [],
        }
        : {
            all: true,
            includeSystem: false,
            includeUnowned: false,
            includeMe: false,
            includeShared: false,
            ownerKeys: [],
        };
}

function ownerFilterHasSelections(filter) {
    return Boolean(
        filter?.includeSystem
        || filter?.includeUnowned
        || filter?.includeMe
        || filter?.includeShared
        || (Array.isArray(filter?.ownerKeys) && filter.ownerKeys.length > 0),
    );
}

function toggleOwnerFilterItem(currentFilter, item, principal) {
    const current = currentFilter || defaultOwnerFilterForPrincipal(principal);
    if (!item) return current;
    if (item.kind === "all") {
        return current.all ? defaultOwnerFilterForPrincipal(principal) : {
            all: true,
            includeSystem: false,
            includeUnowned: false,
            includeMe: false,
            includeShared: false,
            ownerKeys: [],
        };
    }

    const next = {
        ...current,
        all: false,
        ownerKeys: Array.isArray(current.ownerKeys) ? [...current.ownerKeys] : [],
    };
    if (item.kind === "system") next.includeSystem = !next.includeSystem;
    if (item.kind === "unowned") next.includeUnowned = !next.includeUnowned;
    if (item.kind === "me") next.includeMe = !next.includeMe;
    if (item.kind === "shared") next.includeShared = !next.includeShared;
    if (item.kind === "owner" && item.ownerKey) {
        const existingIndex = next.ownerKeys.indexOf(item.ownerKey);
        if (existingIndex >= 0) {
            next.ownerKeys.splice(existingIndex, 1);
        } else {
            next.ownerKeys.push(item.ownerKey);
        }
    }

    return ownerFilterHasSelections(next)
        ? next
        : { all: true, includeSystem: false, includeUnowned: false, includeMe: false, includeShared: false, ownerKeys: [] };
}

// The longest title a person may give a session. A named agent's prefix is
// extra; the server (management-client MAX_SESSION_TITLE_LENGTH) keeps the same
// limit. Folders keep their own, shorter one.
export const RENAME_SESSION_MAX_LENGTH = 100;
const RENAME_FOLDER_MAX_LENGTH = 60;

function comparableAgentTitle(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

/**
 * The named-agent prefix a rename keeps, by the same rule as the server
 * (management-client getNamedAgentTitlePrefix): the longest of the agent's
 * catalog `agentTitles` the title starts with, else the text before the first
 * ": " of an agent session's title. A rename never drops a prefix.
 */
export function getRenameSessionPrefix(session, agentTitles = []) {
    if (!session?.agentId || session?.isSystem) return null;
    const currentTitle = String(session?.title || "").trim();
    let known = null;
    for (const candidate of agentTitles || []) {
        const title = String(candidate || "").trim();
        if (title && currentTitle.startsWith(`${title}: `) && (!known || title.length > known.length)) known = title;
    }
    if (known) return known;
    const separatorIndex = currentTitle.indexOf(": ");
    if (separatorIndex <= 0) return null;
    return currentTitle.slice(0, separatorIndex).trim() || null;
}

function getRenameSessionMaxLength(session) {
    return session?.isGroup ? RENAME_FOLDER_MAX_LENGTH : RENAME_SESSION_MAX_LENGTH;
}

export function getRenameSessionEditableTitle(session, agentTitles = []) {
    const currentTitle = String(session?.title || "").trim();
    if (!currentTitle) return "";

    const prefix = getRenameSessionPrefix(session, agentTitles);
    if (prefix && currentTitle.startsWith(`${prefix}: `)) {
        const suffix = currentTitle.slice(`${prefix}: `.length).trim();
        if (!suffix || suffix === shortSessionIdValue(session?.sessionId)) return "";
        return suffix;
    }

    if (currentTitle === shortSessionIdValue(session?.sessionId)) return "";
    return currentTitle;
}

function formatAgentDisplayTitle(agentName, title) {
    const normalizedTitle = String(title || "").trim();
    if (normalizedTitle) return normalizedTitle;
    const normalizedName = String(agentName || "").trim();
    return normalizedName
        ? normalizedName.charAt(0).toUpperCase() + normalizedName.slice(1)
        : "Agent";
}

// ─── Agent picker: sections and composition ─────────────────────────────
//
// The picker used to be one flat list with `── Shared ──` / `── My agents ──`
// rules through it. That reads fine at six agents and not at all at forty:
// a deployment's own roster and four installed packages arrive as one
// undifferentiated column, and nothing says which agents belong together.
//
// So: two sections. BUILT-IN is every agent baked into the deployment (base
// PilotSwarm plus whatever the layered app ships), INSTALLED is one collapsed
// subsection per agent package. Inside a section, an agent that declares
// `startedBy` nests under the agent that starts it — a package's shape is
// visible before you start a session with it.

export const AGENT_PICKER_BUILTIN_KEY = "builtin";
// Installed packages split by ownership rather than sitting under one heading.
// "shared with the deployment" and "mine, private" are different trust stories
// — a shared package's agents run with the fleet's identity — and a user with
// only one kind should never be asked to read past a heading for the other.
export const AGENT_PICKER_SHARED_KEY = "installed:shared";
export const AGENT_PICKER_MINE_KEY = "installed:mine";

export function agentPickerPackageKey(agent) {
    const scope = String(agent?.packageScope || agent?.scope || "shared");
    const owner = String(agent?.ownerLabel || "");
    return `pkg:${scope}:${owner}:${String(agent?.packageName || "")}`;
}

// Same normalization the agent RESOLVER uses (see normalizeAgentName in
// agent-package-format): the runtime matches names case- and
// punctuation-insensitively, so "Editor_In_Chief" and "editor-in-chief" are
// one agent. Matching on the raw string here would nest by a stricter rule
// than the thing it is describing.
function normalizeAgentKey(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Order a set of agents as a forest: entry points first, each immediately
 * followed by the agents it creates.
 *
 * An entry point is an agent no OTHER agent in the same set creates. That is
 * the whole definition — there is no `main` field to declare and keep honest,
 * and a package with one, several or zero entry points all render correctly
 * from the same rule.
 *
 * `startedBy` names that do not resolve inside the set are ignored rather than
 * treated as errors: a package may legitimately be called by a deployment
 * agent, and an agent must never vanish from the picker because of a typo.
 */
function orderAgentsByComposition(agents) {
    const byName = new Map();
    for (const agent of agents) {
        if (agent?.agentName) byName.set(normalizeAgentKey(agent.agentName), agent);
    }

    const childrenOf = new Map();
    const parentOf = new Map();
    for (const agent of agents) {
        const self = normalizeAgentKey(agent.agentName);
        const parents = (agent.startedBy || [])
            .map((name) => normalizeAgentKey(name))
            .filter((name) => name && byName.has(name) && name !== self);
        if (parents.length === 0) continue;
        // First resolvable creator wins the nesting slot. An agent started by
        // two entry points is real; showing it twice would double-count the
        // section and make Enter ambiguous.
        const parent = parents[0];
        parentOf.set(agent, parent);
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        childrenOf.get(parent).push(agent);
    }

    // Whether a name in `startedBy` resolved to an agent in THIS set is the
    // signal, not whether the field was present. A package that names a
    // creator in another package — or misspells one — has an agent that
    // nothing here starts, and it must stay an entry point rather than
    // becoming permanently unstartable in a section that still claims it as
    // one. (This is where the default for `supportsDirectStart` is applied;
    // an explicit value always wins.)
    const isNested = (agent) => parentOf.has(agent);
    const startable = (agent) => (
        typeof agent.supportsDirectStart === "boolean"
            ? agent.supportsDirectStart
            : !isNested(agent)
    );

    const ordered = [];
    const emitted = new Set();
    const emit = (agent, depth, parentName) => {
        // Also the cycle guard: a → b → a stops here rather than recursing.
        if (emitted.has(agent)) return;
        emitted.add(agent);
        ordered.push({
            ...agent,
            depth,
            parentAgentName: parentName || null,
            supportsDirectStart: startable(agent),
        });
        for (const child of childrenOf.get(normalizeAgentKey(agent.agentName)) || []) {
            emit(child, depth + 1, agent.agentName);
        }
    };

    for (const agent of agents) {
        if (isNested(agent)) continue;
        emit(agent, 0, null);
    }
    // Whatever is left is inside a cycle. Promote the CYCLE MEMBERS — the ones
    // whose parent chain returns to themselves — and let the recursion carry
    // their descendants down at the right depth. Promoting in array order
    // instead would surface an ordinary sub-agent as an entry point purely
    // because it happened to be listed before the cycle it hangs off.
    const inCycle = (agent) => {
        const seen = new Set();
        let current = agent;
        while (current && !seen.has(current)) {
            seen.add(current);
            current = byName.get(parentOf.get(current));
            if (current === agent) return true;
        }
        return false;
    };
    for (const agent of agents) {
        if (!emitted.has(agent) && inCycle(agent)) emit(agent, 0, null);
    }
    // Belt and braces: nothing may be dropped, whatever shape the graph is in.
    for (const agent of agents) emit(agent, 0, null);
    return ordered;
}

/**
 * Flatten the catalog into the VISIBLE row list the picker navigates.
 *
 * Section headings are items, not decoration: arrow keys walk onto them and
 * Enter toggles them, so the whole dialog is reachable without a mouse. Rows
 * inside a collapsed section are simply absent, which is what keeps
 * `selectedIndex` a plain index into this array.
 */
/** Where the cursor starts. See the call site for why it is not just 0. */
export function agentPickerInitialIndex(items = []) {
    const firstAgent = items.findIndex((item) => item.kind !== "section");
    if (firstAgent >= 0) return firstAgent;
    const firstClosed = items.findIndex((item) => item.kind === "section" && item.collapsed);
    return firstClosed >= 0 ? firstClosed : 0;
}

/** How the picker may be ordered. `used` is per-person; the rest are stable. */
export const AGENT_PICKER_SORTS = ["used", "name", "package"];
export const AGENT_PICKER_DEFAULT_SORT = "used";

/** Profile-settings key holding this person's per-agent start counts. */
export const AGENT_USAGE_SETTING = "agentPickerUsage";

/** Everything a query is matched against, lowercased once per agent. */
function agentHaystack(agent) {
    return [
        agent?.label, agent?.agentName, agent?.title, agent?.description,
        agent?.packageTitle, agent?.packageName,
        ...(Array.isArray(agent?.tools) ? agent.tools : []),
    ].filter(Boolean).join(" ").toLowerCase();
}

/**
 * Lexical match: every whitespace-separated term must appear somewhere in the
 * agent's text. AND rather than OR, because "rcakit pg" should narrow to one
 * agent rather than widen to everything mentioning either word.
 *
 * The score only ranks matches against each other — a name hit outranks a
 * description hit, and a prefix outranks a mid-word hit, so typing "rca" puts
 * the agents CALLED rcakit above the ones that merely mention it.
 */
export function scoreAgentMatch(agent, query) {
    const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return 0;
    const hay = agentHaystack(agent);
    const name = `${agent?.label || ""} ${agent?.agentName || ""}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
        if (!hay.includes(term)) return -1;          // every term must land
        if (name.startsWith(term)) score += 6;
        else if (new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(name)) score += 4;
        else if (name.includes(term)) score += 3;
        else score += 1;
    }
    return score;
}

function agentUsageCount(usage, agent) {
    if (!usage || !agent?.agentName) return 0;
    return Number(usage[String(agent.agentName)]) || 0;
}

function compareAgentsForSort(sort, usage) {
    const byName = (a, b) => String(a.label || a.agentName || "")
        .localeCompare(String(b.label || b.agentName || ""), undefined, { sensitivity: "base" });
    if (sort === "name") return byName;
    if (sort === "package") {
        return (a, b) => String(a.packageTitle || a.packageName || "")
            .localeCompare(String(b.packageTitle || b.packageName || ""), undefined, { sensitivity: "base" })
            || byName(a, b);
    }
    // "used": most-started first, then alphabetical so the long tail of
    // never-started agents is not in arbitrary order.
    return (a, b) => agentUsageCount(usage, b) - agentUsageCount(usage, a) || byName(a, b);
}

/**
 * The picker list: ONE ROW PER AGENT.
 *
 * The old shape gave each package a header row and then repeated its agents
 * beneath. Nearly every package holds exactly one agent, so that spent two
 * rows saying the same thing twice and pushed the list past a screen. The
 * package is still shown — as trailing metadata on the row it belongs to,
 * and as a sort key — but it no longer costs a row of its own.
 */
export function buildAgentPickerItems(catalog = [], opts = {}) {
    const {
        query = "",
        sort = AGENT_PICKER_DEFAULT_SORT,
        usage = null,
        genericItem = null,
        workflowItems = [],
    } = opts || {};

    // Generic sits ABOVE everything and never filters out on an empty query:
    // it is not an agent, it is the absence of one, and it is the most common
    // pick. A typed query does filter it, so search can reach past it.
    const items = [];
    const terms = String(query || "").trim();
    if (genericItem && (!terms || scoreAgentMatch({ label: genericItem.label, description: genericItem.description }, terms) >= 0)) {
        items.push({ ...genericItem, depth: 0 });
    }

    // Composition still decides whether an agent can be STARTED — `startedBy`
    // resolving inside its own set is what makes it called-only. The flat list
    // drops the nesting, not that derivation, so each set still goes through
    // orderAgentsByComposition; only its ordering is discarded here.
    const raw = catalog.filter((agent) => agent && agent.kind !== "section");
    const sets = new Map();
    for (const agent of raw) {
        const key = agent.builtin ? "builtin" : agentPickerPackageKey(agent);
        if (!sets.has(key)) sets.set(key, []);
        sets.get(key).push(agent);
    }
    const agents = [];
    for (const set of sets.values()) {
        for (const agent of orderAgentsByComposition(set)) agents.push({ ...agent, depth: 0 });
    }

    const scored = terms
        ? agents.map((agent) => ({ agent, score: scoreAgentMatch(agent, terms) })).filter((row) => row.score >= 0)
        : agents.map((agent) => ({ agent, score: 0 }));

    const compare = compareAgentsForSort(sort, usage);
    scored.sort((a, b) => (terms ? b.score - a.score : 0) || compare(a.agent, b.agent));

    for (const { agent } of scored) {
        items.push({
            ...agent,
            depth: 0,
            usageCount: agentUsageCount(usage, agent),
        });
    }

    // Stage 2.3 (P1, P2): the packages' Workflow Definitions, after the agents, by name (or package, then name). Choosing
    // one makes a session that runs it. They are not counted in "most used": that counts agents.
    const workflows = (Array.isArray(workflowItems) ? workflowItems : []).filter((item) => item?.kind === "workflow");
    const workflowRows = terms
        ? workflows.map((item) => ({ item, score: scoreAgentMatch(item, terms) })).filter((row) => row.score >= 0)
        : workflows.map((item) => ({ item, score: 0 }));
    const compareWorkflows = compareAgentsForSort(sort === "package" ? "package" : "name", null);
    workflowRows.sort((a, b) => (terms ? b.score - a.score : 0) || compareWorkflows(a.item, b.item));
    for (const { item } of workflowRows) items.push({ ...item, depth: 0, usageCount: 0 });
    return items;
}

/**
 * Stage 2.3 (P1, P2): the new-session picker's Workflows: one row per package Workflow Definition the person can use
 * (listCreatableWorkflows), with its card's words. A row without a <package>/<name> reference is left out.
 */
export function workflowPickerItems(workflows = []) {
    if (!Array.isArray(workflows)) return [];
    const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
    const words = (value) => (value && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value).filter(([key, entry]) => key && typeof entry === "string").map(([key, entry]) => ({ id: key, text: entry })) : []);
    return workflows.flatMap((workflow) => {
        const ref = text(workflow?.ref);
        if (!ref || !ref.includes("/")) return [];
        const name = text(workflow.name) ?? ref.slice(ref.indexOf("/") + 1);
        return [{
            id: `workflow:${ref}`,
            kind: "workflow",
            group: "workflow",
            ref,
            agentName: name,
            title: name,
            description: text(workflow.description) ?? "",
            whenToUse: text(workflow.whenToUse),
            effects: text(workflow.effects),
            // Stage 2 review S2SF-F4: what the definition itself shows of its effects (its script and agent steps), whatever its card says.
            checked: workflow.checked && typeof workflow.checked === "object" ? text(workflow.checked.words) : null,
            suggestedModel: text(workflow.model),
            // W3: the server's answer for running this Workflow as you; the create decides again.
            ...(workflow.runAsMe && typeof workflow.runAsMe === "object" ? { runAsMe: workflow.runAsMe } : {}),
            // OF-S2-7: its agent steps (checked from the definition) and its card's model hints, in words, by agent node.
            agentNodes: Array.isArray(workflow.checked?.agents) ? workflow.checked.agents.filter((id) => typeof id === "string") : [],
            modelHints: words(workflow.modelHints),
            inputs: (Array.isArray(workflow.inputs) ? workflow.inputs : []).filter((input) => text(input?.name))
                .map((input) => ({ name: input.name, required: input.required === true })),
            outcomes: words(workflow.outcomes),
            asks: words(workflow.asks),
            packageName: text(workflow.package),
            packageTitle: text(workflow.packageTitle),
            packageSemver: text(workflow.semver),
            packageScope: workflow.scope === "user" ? "user" : "shared",
            mine: workflow.mine === true,
            tools: [],
            supportsDirectStart: true,
            builtin: false,
        }];
    });
}

function buildPromptAttachmentToken(filename) {
    return `📎 ${JSON.stringify(String(filename ?? ""))}`;
}

function extractPromptReferenceContext(prompt, cursorIndex) {
    const text = String(prompt || "");
    const safeCursor = clampPromptCursor(text, cursorIndex, text.length);
    const left = text.slice(0, safeCursor);
    const match = left.match(/(^|\s)(@@?)([^\s]*)$/u);
    if (!match) return null;

    const trigger = match[2];
    const query = String(match[3] || "");
    return {
        kind: trigger === "@@" ? "sessions" : "artifacts",
        query,
        signature: `${trigger}${query}`,
        tokenStart: (match.index || 0) + String(match[1] || "").length,
        tokenEnd: safeCursor,
    };
}

function replacePromptTextRange(prompt, start, end, replacement) {
    const safePrompt = String(prompt || "");
    const rangeStart = clampPromptCursor(safePrompt, start, 0);
    const rangeEnd = clampPromptCursor(safePrompt, end, rangeStart);
    const nextText = String(replacement || "");
    return {
        prompt: `${safePrompt.slice(0, rangeStart)}${nextText}${safePrompt.slice(rangeEnd)}`,
        cursor: rangeStart + nextText.length,
    };
}

function normalizePromptReferenceLabel(value, fallback = "session") {
    const text = String(value || "").replace(/\s+/gu, " ").trim();
    return text || fallback;
}

function buildPromptSessionReferenceText(session) {
    const sessionId = String(session?.sessionId || "").trim();
    const fallbackLabel = shortSessionIdValue(sessionId) || "session";
    const label = normalizePromptReferenceLabel(session?.title, fallbackLabel);
    return `Referenced session: ${label} — session://${sessionId}`;
}

function replacePromptReferenceContext(prompt, context, replacement) {
    if (!context) {
        return insertPromptTextAtCursor(prompt, String(prompt || "").length, replacement);
    }
    const safePrompt = String(prompt || "");
    const nextChar = safePrompt.slice(context.tokenEnd, context.tokenEnd + 1);
    const needsTrailingSpace = !nextChar || /\s/u.test(nextChar);
    return replacePromptTextRange(
        safePrompt,
        context.tokenStart,
        context.tokenEnd,
        `${String(replacement || "")}${needsTrailingSpace ? " " : ""}`,
    );
}

function stripPromptAttachmentTokens(prompt, attachments = []) {
    let cleaned = String(prompt || "");
    for (const attachment of attachments || []) {
        const token = String(attachment?.token || "").trim();
        if (!token) continue;
        cleaned = cleaned.split(token).join(" ");
    }
    return cleaned
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

// Raster types + caps for image prompt attachments. Mirrors the SDK's
// IMAGE_ATTACHMENT_CONTENT_TYPES / ATTACHMENT_MAX_BYTES — the server is the
// enforcement point; these exist so the composer rejects early with a clear
// message instead of a failed send.
export const IMAGE_PROMPT_ATTACHMENT_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const IMAGE_PROMPT_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
export const IMAGE_PROMPT_ATTACHMENT_MAX_COUNT = 4;

const PROMPT_ARTIFACT_UPLOAD_MAX_ATTEMPTS = 10;

function isArtifactAlreadyExistsError(error) {
    if (error?.code) return error.code === "ARTIFACT_ALREADY_EXISTS";
    return Number(error?.status ?? error?.statusCode) === 409;
}

const IMAGE_PROMPT_ATTACHMENT_EXTENSION_TYPES = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
]);

export function classifyPromptImageContentType(file) {
    const contentType = String(file?.type || "").trim().toLowerCase();
    if (IMAGE_PROMPT_ATTACHMENT_TYPES.has(contentType)) return contentType;
    if (contentType) return null;
    const filename = String(file?.name || "").toLowerCase();
    for (const [extension, inferredType] of IMAGE_PROMPT_ATTACHMENT_EXTENSION_TYPES) {
        if (filename.endsWith(extension)) return inferredType;
    }
    return null;
}

function splitPromptArtifactFilename(filename) {
    const safeName = String(filename || "attachment").replace(/[/\\]/g, "_").trim() || "attachment";
    const compound = /\.tar\.(?:gz|bz2|xz|zst)$/i.exec(safeName);
    if (compound) return { stem: safeName.slice(0, -compound[0].length), extension: compound[0] };
    const dot = safeName.lastIndexOf(".");
    if (dot <= 0) return { stem: safeName, extension: "" };
    return { stem: safeName.slice(0, dot), extension: safeName.slice(dot) };
}

function nextPromptArtifactFilename(filename, usedNames) {
    const { stem, extension } = splitPromptArtifactFilename(filename);
    let candidate = `${stem}${extension}`;
    for (let suffix = 2; usedNames.has(candidate); suffix += 1) {
        candidate = `${stem} (${suffix})${extension}`;
    }
    usedNames.add(candidate);
    return candidate;
}

function attachUploadToPromptDraft(draft, upload, sessionId) {
    const prompt = String(draft?.prompt || "");
    const attachments = Array.isArray(draft?.attachments) ? draft.attachments.filter(Boolean) : [];
    const filename = String(upload?.filename ?? "");
    const token = buildPromptAttachmentToken(filename);
    const existingAttachmentIndex = attachments.findIndex((attachment) => (
        attachment?.sessionId === sessionId && attachment?.filename === filename
    ));
    const existingToken = existingAttachmentIndex >= 0 ? attachments[existingAttachmentIndex]?.token : null;
    const insertion = existingAttachmentIndex === -1 || !prompt.includes(existingToken || token)
        ? insertPromptTextAtCursor(prompt, Number.isFinite(draft?.cursor) ? draft.cursor : prompt.length, `${token} `)
        : { prompt, cursor: Number.isFinite(draft?.cursor) ? draft.cursor : prompt.length };
    const nextAttachment = {
        id: `${sessionId}/${filename}`,
        sessionId,
        filename,
        resolvedPath: upload.resolvedPath || upload.localPath || filename,
        sizeBytes: upload.sizeBytes,
        token,
    };
    return {
        prompt: insertion.prompt,
        cursor: insertion.cursor,
        attachments: existingAttachmentIndex >= 0
            ? attachments.map((attachment, index) => (index === existingAttachmentIndex
                ? { ...attachment, ...nextAttachment }
                : attachment))
            : [...attachments, nextAttachment],
        existingAttachmentIndex,
        token,
    };
}

function sanitizePromptAttachmentLabel(filename) {
    return String(filename ?? "")
        .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "�")
        .replace(/\[/gu, "［")
        .replace(/\]/gu, "］")
        .replace(/\\/gu, "＼");
}

function expandPromptAttachments(prompt, attachments = []) {
    const validAttachments = Array.isArray(attachments)
        // Image attachments are model-visible (sent as blob attachments by the
        // worker) — they inject NO text ref. Generic artifact attachments
        // expand into session-qualified artifact:// pointers.
        ? attachments.filter((attachment) => attachment?.sessionId && attachment?.filename && attachment?.kind !== "image")
        : [];
    if (validAttachments.length === 0) return String(prompt || "");

    const attachmentRefs = validAttachments.map((attachment) => (
        `[Attached file: ${sanitizePromptAttachmentLabel(attachment.filename)} — ${artifactUri(attachment.sessionId, attachment.filename)}]`
    ));
    const cleanedPrompt = stripPromptAttachmentTokens(prompt, validAttachments);
    return attachmentRefs.join("\n") + (cleanedPrompt ? `\n\n${cleanedPrompt}` : "");
}

function clampRenameSessionValue(value, maxLength) {
    const text = String(value || "").replace(/\r?\n/g, " ");
    const limit = Math.max(0, Number(maxLength) || 0);
    if (text.length <= limit) return text;
    // Keep surrogate pairs (emoji) whole at the limit, as the server does.
    const end = limit > 0 && /[\uD800-\uDBFF]/u.test(text[limit - 1]) ? limit - 1 : limit;
    return text.slice(0, end);
}

function displayWidth(value) {
    return Array.from(String(value || "")).length;
}

function normalizeRenderableLines(lines) {
    const normalized = [];
    for (const line of lines || []) {
        if (line?.kind === "markup") {
            const parsed = parseTerminalMarkupRuns(line.value || "");
            for (const parsedLine of parsed) {
                normalized.push(parsedLine);
            }
            continue;
        }
        if (Array.isArray(line)) {
            normalized.push(line);
            continue;
        }
        normalized.push(line);
    }
    return normalized;
}

function countWrappedTextLines(text, width) {
    const safeWidth = Math.max(1, Number(width) || 1);
    const renderedWidth = displayWidth(text);
    return Math.max(1, Math.ceil(renderedWidth / safeWidth));
}

function countWrappedRenderableLines(lines, width) {
    const safeWidth = Math.max(1, Number(width) || 1);
    return normalizeRenderableLines(lines).reduce((sum, line) => {
        if (!line) return sum + 1;
        if (Array.isArray(line)) {
            const lineWidth = line.reduce((acc, run) => acc + displayWidth(run?.text || ""), 0);
            return sum + Math.max(1, Math.ceil(lineWidth / safeWidth));
        }
        return sum + countWrappedTextLines(line.text || "", safeWidth);
    }, 0);
}

function clampPromptCursor(prompt, cursor) {
    const text = String(prompt || "");
    return Math.max(0, Math.min(Number(cursor) || 0, text.length));
}

function splitPromptLines(prompt) {
    return String(prompt || "").split("\n");
}

function getPromptCursorPosition(prompt, cursor) {
    const prefix = String(prompt || "").slice(0, clampPromptCursor(prompt, cursor));
    const lines = prefix.split("\n");
    const currentLine = lines[lines.length - 1] || "";
    return {
        line: Math.max(0, lines.length - 1),
        column: currentLine.length,
    };
}

function getPromptCursorIndex(prompt, line, column) {
    const lines = splitPromptLines(prompt);
    const safeLine = Math.max(0, Math.min(Number(line) || 0, Math.max(0, lines.length - 1)));
    const safeColumn = Math.max(0, Math.min(Number(column) || 0, lines[safeLine]?.length || 0));
    let index = 0;
    for (let currentLine = 0; currentLine < safeLine; currentLine += 1) {
        index += (lines[currentLine]?.length || 0) + 1;
    }
    return clampPromptCursor(prompt, index + safeColumn);
}

function insertPromptTextAtCursor(prompt, cursor, text) {
    const safePrompt = String(prompt || "");
    const safeCursor = clampPromptCursor(safePrompt, cursor);
    const insertion = String(text || "");
    return {
        prompt: `${safePrompt.slice(0, safeCursor)}${insertion}${safePrompt.slice(safeCursor)}`,
        cursor: safeCursor + insertion.length,
    };
}

function deletePromptCharBackward(prompt, cursor) {
    const safePrompt = String(prompt || "");
    const safeCursor = clampPromptCursor(safePrompt, cursor);
    if (safeCursor <= 0) {
        return { prompt: safePrompt, cursor: safeCursor };
    }
    return {
        prompt: `${safePrompt.slice(0, safeCursor - 1)}${safePrompt.slice(safeCursor)}`,
        cursor: safeCursor - 1,
    };
}

function isWordBoundaryWhitespace(value) {
    return /\s/u.test(value || "");
}

function movePromptCursorByWord(prompt, cursor, direction) {
    const safePrompt = String(prompt || "");
    let index = clampPromptCursor(safePrompt, cursor);
    if (direction < 0) {
        while (index > 0 && isWordBoundaryWhitespace(safePrompt[index - 1])) index -= 1;
        while (index > 0 && !isWordBoundaryWhitespace(safePrompt[index - 1])) index -= 1;
        return index;
    }
    while (index < safePrompt.length && isWordBoundaryWhitespace(safePrompt[index])) index += 1;
    while (index < safePrompt.length && !isWordBoundaryWhitespace(safePrompt[index])) index += 1;
    return index;
}

function deletePromptWordBackward(prompt, cursor) {
    const safePrompt = String(prompt || "");
    const safeCursor = clampPromptCursor(safePrompt, cursor);
    const nextCursor = movePromptCursorByWord(safePrompt, safeCursor, -1);
    if (nextCursor === safeCursor) {
        return { prompt: safePrompt, cursor: safeCursor };
    }
    return {
        prompt: `${safePrompt.slice(0, nextCursor)}${safePrompt.slice(safeCursor)}`,
        cursor: nextCursor,
    };
}

function movePromptCursorVertically(prompt, cursor, direction) {
    const lines = splitPromptLines(prompt);
    if (lines.length <= 1) return clampPromptCursor(prompt, cursor);
    const position = getPromptCursorPosition(prompt, cursor);
    const targetLine = Math.max(0, Math.min(position.line + direction, lines.length - 1));
    if (targetLine === position.line) return clampPromptCursor(prompt, cursor);
    return getPromptCursorIndex(prompt, targetLine, position.column);
}

// Automatic scroll-up expansion stops here; past it the user must ask for more
// explicitly. Exported so a surface can SHOW that control — the portal had no
// way to trigger EXPAND_HISTORY at all, so on a busy session (tens of thousands
// of events) scrolling up simply died with a status line telling the user to
// press a key that only exists in the host.
export const AUTO_HISTORY_EVENT_SOFT_CAP = 3_000;
const INSPECTOR_BOTTOM_ANCHORED_TABS = new Set(["logs", "sequence"]);
const FILE_PREVIEW_CHAR_LIMIT = 200_000;
const MARKDOWN_FILE_EXTENSIONS = new Set([
    ".md",
    ".markdown",
    ".mdown",
    ".mkd",
    ".mdx",
]);
const JSON_FILE_EXTENSIONS = new Set([
    ".json",
    ".jsonl",
]);
const BINARY_PREVIEW_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".svg",
    ".ico",
    ".pdf",
    ".zip",
    ".gz",
    ".tgz",
    ".tar",
    ".wasm",
    ".sqlite",
    ".db",
]);

function fileExtension(filename) {
    const value = String(filename || "");
    const lastDot = value.lastIndexOf(".");
    return lastDot >= 0 ? value.slice(lastDot).toLowerCase() : "";
}

function isBinaryPreview(filename, contentType = "") {
    const ext = fileExtension(filename);
    const normalizedType = String(contentType || "").toLowerCase();
    if (BINARY_PREVIEW_EXTENSIONS.has(ext)) return true;
    return normalizedType.startsWith("image/")
        || normalizedType === "application/pdf"
        || normalizedType.startsWith("application/zip")
        || normalizedType === "application/wasm";
}

// How recent a `session.artifact_presented` event must be for the portal to
// act on it. Long enough to survive a slow turn and a brief reconnect; short
// enough that a catch-up burst after a long disconnect does not reorganize the
// workspace around something the agent said ages ago.
const PRESENTED_ARTIFACT_FRESHNESS_MS = 120_000;

function truncateFilePreview(content, limit = FILE_PREVIEW_CHAR_LIMIT) {
    const text = String(content ?? "");
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}\n\n[Preview truncated at ${limit.toLocaleString()} characters. Open the artifact directly if you need the full file.]`;
}

function formatPreviewBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return "?";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) {
        const kb = bytes / 1024;
        return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
    }
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function buildBinaryPreviewNote(filename, contentType = "", sizeBytes = null) {
    const lines = [
        `Preview is not available here for ${filename}.`,
        "",
    ];
    if (contentType) {
        lines.push(`Type: ${contentType}`);
    }
    if (sizeBytes != null) {
        lines.push(`Size: ${formatPreviewBytes(sizeBytes)}`);
    }
    lines.push("Download the artifact to open it in the default app.");
    return lines.join("\n");
}

function normalizePreviewPayload(filename, rawContent, contentType = "", metadata = null) {
    const normalizedType = String(contentType || "").toLowerCase();
    const ext = fileExtension(filename);

    if (metadata?.isBinary === true || isBinaryPreview(filename, contentType)) {
        return {
            content: buildBinaryPreviewNote(filename, metadata?.contentType || contentType, metadata?.sizeBytes ?? null),
            contentType: metadata?.contentType || contentType || "application/octet-stream",
            renderMode: "note",
            isBinary: true,
            sizeBytes: metadata?.sizeBytes ?? null,
            uploadedAt: metadata?.uploadedAt || "",
            source: metadata?.source || "agent",
        };
    }

    const truncatedText = truncateFilePreview(rawContent);
    if (MARKDOWN_FILE_EXTENSIONS.has(ext) || normalizedType.includes("markdown")) {
        return {
            content: truncatedText,
            contentType: contentType || "text/markdown",
            renderMode: "markdown",
            isBinary: false,
            sizeBytes: metadata?.sizeBytes ?? null,
            uploadedAt: metadata?.uploadedAt || "",
            source: metadata?.source || "agent",
        };
    }

    if (JSON_FILE_EXTENSIONS.has(ext) || normalizedType.includes("json")) {
        try {
            return {
                content: truncateFilePreview(JSON.stringify(JSON.parse(String(rawContent ?? "")), null, 2)),
                contentType: contentType || "application/json",
                renderMode: "text",
            };
        } catch {
            return {
                content: truncatedText,
                contentType: contentType || "application/json",
                renderMode: "text",
            };
        }
    }

    return {
        content: truncatedText,
        contentType: contentType || "text/plain",
        renderMode: "text",
    };
}

/** How long a fetched artifact list is trusted before a refetch. */
const FILES_LIST_TTL_MS = 10_000;
// How long keyboard navigation must rest on a session before it is fetched.
// Long enough that scrolling past a row costs nothing, short enough that
// landing on one feels immediate. The Workflow Definitions reads wait for the same settle (web-app.js, workflow-tab.js).
export const SESSION_NAV_SETTLE_MS = 140;
// Ceiling on the window a session re-opens with, in events (5 history pages).
//
// `loadedEventLimit` is sticky: scrolling back through a long session escalates
// it 300 -> 1000 -> 3000 -> 10000, and ensureSessionHistory then re-requested
// that expanded size on EVERY switch-in, for the life of the tab. So one trip
// through the history of a busy session made it permanently expensive to open —
// 10k events re-fetched, re-derived and re-laid-out each time. Paging back
// still expands freely while you are in the session; re-entering starts bounded.
const HISTORY_REENTRY_MAX_EVENTS = 1_500;

// ── Provider budgets ────────────────────────────────────────────────
//
// The model: docs/proposals/providers-and-budgets.md. A provider is a name
// with a credential and a budget; a session runs `provider:model` and that
// provider is charged. There are no pools, no payers and no access lists —
// what a person may spend is decided by QUANTITY (limits, and an allowance
// that divides each limit), never by identity.
//
// The surface reads this out of `state.budget` through
// `selectProviderTable`. The one helper here is for the model PICKER, which
// cannot: it reads the namespace fresh when it opens, because a provider
// created a minute ago has to be offerable without a page load.

const PICKER_PERIOD_TITLE = { day: "Daily", week: "Weekly", month: "Monthly" };

/**
 * The message the server wrote, unchanged.
 *
 * A provider refusal is written for the person who hit it and names the
 * remedy — "the cluster default must be a shared provider", "there is no
 * provider named carol-ghcp". Replacing it with a generic sentence throws
 * away the only part of the answer anyone can act on. Only a failure with
 * nothing to say at all gets a fallback.
 */
function budgetRefusalMessage(error) {
    const message = typeof error?.message === "string" ? error.message.trim() : "";
    if (message) return message;
    const raw = String(error ?? "").trim();
    return raw || "The request failed.";
}

/**
 * What the model picker prints beside a provider, so the choice is made
 * knowing. The state names are the ones `selectProviderTable` uses, so a
 * component can style both from one set of classes.
 *
 * A provider with no STATUS row gets "unknown", never a confident "no
 * limits": one is a claim about the budget and the other is an admission
 * that it was not read, and only one of them is safe to act on.
 */
function providerPickerNote(provider, statusRow, now = Date.now()) {
    if (provider?.hasCredential === false) {
        return { state: "no_credential", text: "no credential — nothing can run on it" };
    }
    const held = provider?.holdIndefinite === true
        || (provider?.holdUntilUtc ? Date.parse(provider.holdUntilUtc) > now : false);
    if (held) {
        return { state: "hold", text: "on hold — new turns wait until it is released" };
    }
    if (!statusRow) return { state: "unknown", text: "budget unknown" };
    const rules = Array.isArray(statusRow.rules) ? statusRow.rules : [];
    if (rules.length === 0) return { state: "no_limits", text: "no limit" };
    // The binding one: what is already stopping turns, else what is nearest
    // to stopping them. Ranking by percentage alone put a comfortable weekly
    // limit above a daily one that was already full.
    const scored = rules.map((rule) => {
        const limitTokens = Number(rule?.limitTokens) || 0;
        const usedTokens = Number(rule?.usedTokens) || 0;
        const ceilingTokens = rule?.ceilingTokens == null ? null : Number(rule.ceilingTokens);
        const yourUsedTokens = Number(rule?.yourUsedTokens) || 0;
        return {
            periodLabel: PICKER_PERIOD_TITLE[rule?.period] || String(rule?.period || ""),
            pct: limitTokens > 0 ? Math.floor((usedTokens / limitTokens) * 100) : 0,
            atLimit: limitTokens > 0 && usedTokens >= limitTokens,
            atCeiling: ceilingTokens != null && ceilingTokens > 0 && yourUsedTokens >= ceilingTokens,
        };
    });
    const worst = [...scored].sort((a, b) => (
        ((a.atLimit || a.atCeiling) ? 0 : 1) - ((b.atLimit || b.atCeiling) ? 0 : 1) || b.pct - a.pct
    ))[0];
    if (worst.atLimit) {
        return {
            state: "at_limit",
            text: `at its ${worst.periodLabel.toLowerCase()} limit — a session here waits for the reset`,
        };
    }
    // The provider still has room; this person does not. Different remedy,
    // so different words: raising the limit changes nothing here.
    if (worst.atCeiling) {
        return {
            state: "at_limit",
            text: `your share of its ${worst.periodLabel.toLowerCase()} limit is used up`,
        };
    }
    return { state: "under_limit", text: `${worst.pct}% of its ${worst.periodLabel.toLowerCase()} limit used` };
}

/**
 * Whether the last workflow read model request (`attempt`) was for this
 * identity: the same run selection and session row version, and at least
 * the events loaded now (no history loaded matches only no history loaded).
 */
/** Review UI3-F6: how many pages of 200 events a Workflow's watch reads when it starts again, before it reloads its history. */
const WORKFLOW_WATCH_CATCH_UP_PAGES = 5;

/** Review UI3-F2: how long after a failed read of a Workflow's model it is read again (when it is still wanted). */
const WORKFLOW_READ_RETRY_MS = 30_000;

function workflowReadAttemptCurrent(attempt, identity) {
    if (!attempt || (attempt.runId ?? null) !== identity.runId) return false;
    if ((attempt.sessionUpdatedAt ?? null) !== identity.sessionUpdatedAt) return false;
    if (identity.afterSeq === null) return attempt.afterSeq === null;
    return Number.isSafeInteger(attempt.afterSeq) && attempt.afterSeq >= identity.afterSeq;
}

/** A read model failure as the workflow pane shows it: its message, at most 300 characters. */
function boundedWorkflowReadError(error) {
    const text = String(error?.message || error || "The request failed.");
    return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

export class PilotSwarmUiController {
    /**
     * `sentPrompts` (optional) keeps the prompts that wait for their turn for
     * the next page of a browser tab: { list, put, remove } by owner and
     * session. Give it to one controller per page.
     */
    constructor({ store, transport, sentPrompts = null }) {
        this.store = store;
        this.transport = transport;
        this.sentPrompts = sentPrompts;
        this.catalogTimer = null;
        this.activeSessionUnsub = null;
        this.activeSessionSubscriptionId = null;
        this.activeSessionDetailTimer = null;
        this.activeSessionDetailSessionId = null;
        this.sessionRefreshTimer = null;
        this.sessionHistoryLoads = new Map();
        this.sessionHistoryExpansionLoads = new Map();
        this.sessionOrchestrationStatsLoads = new Map();
        this.outboxFlushPromises = new Map();
        // Per session: the events after `after` may be unread, although a later
        // live event moved the history's cursor on. `failed`: read them soon.
        this._unreadEvents = new Map();
        this.logUnsubscribe = null;
        this.promptReferenceSignature = null;
        this.promptReferenceSyncVersion = 0;
        this.chatTopHistoryLoadArmed = false;
        this.chatTopHistoryLoadSessionId = null;
    }

    getState() {
        return this.store.getState();
    }

    subscribe(listener) {
        return this.store.subscribe(listener);
    }

    dispatch(action) {
        if ((this._previewReads?.size || this._staleArtifactEntries?.size) && action && typeof action === "object") {
            if (action.type === "sessions/gone" && action.sessionId && !isVirtualSessionRowId(action.sessionId)) {
                supersedePreviewReads(this._previewReads, action.sessionId);
                this._staleArtifactEntries?.delete(action.sessionId);
            } else if (action.type === "sessions/deltaLoaded" && Array.isArray(action.sessions)) {
                for (const row of action.sessions) {
                    if (row?.sessionId && (row.deletedAt != null || row.deleted === true)) {
                        supersedePreviewReads(this._previewReads, row.sessionId);
                        this._staleArtifactEntries?.delete(row.sessionId);
                    }
                }
            } else if (action.type === "files/evictPreviews" && Array.isArray(action.sessionIds)) {
                for (const id of action.sessionIds) {
                    if (id) supersedePreviewReads(this._previewReads, id);
                }
            } else if (action.type === "files/deleted" && action.sessionId && action.filename) {
                supersedePreviewReads(this._previewReads, action.sessionId, action.filename);
                const stale = this._staleArtifactEntries?.get(action.sessionId);
                stale?.delete(action.filename);
                if (stale?.size === 0) this._staleArtifactEntries.delete(action.sessionId);
            }
        }
        return this.store.dispatch(action);
    }

    batch(fn) {
        return typeof this.store?.batch === "function" ? this.store.batch(fn) : fn();
    }

    setStatus(text) {
        this.dispatch({ type: "ui/status", text });
    }

    setSessionStatus(sessionId, text) {
        if (!sessionId) {
            this.setStatus(text);
            return;
        }
        this.dispatch({ type: "ui/sessionStatus", sessionId, text });
    }

    beginPromptUpload(sessionId, count, kind = "attachment") {
        this._promptUploadGeneration = (this._promptUploadGeneration || 0) + 1;
        const generation = `prompt-upload:${this._promptUploadGeneration}`;
        this.dispatch({
            type: "ui/promptUpload",
            upload: { sessionId, generation, count, kind },
        });
        return generation;
    }

    endPromptUpload(sessionId, generation) {
        this.dispatch({ type: "ui/promptUpload", sessionId, generation });
    }

    transferPromptUploads(fromSessionId, toSessionId) {
        if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
        const generations = this.getState().ui.promptUploads?.[fromSessionId]?.generations || {};
        for (const [generation, upload] of Object.entries(generations)) {
            this.dispatch({ type: "ui/promptUpload", sessionId: fromSessionId, generation });
            this.dispatch({
                type: "ui/promptUpload",
                upload: {
                    sessionId: toSessionId,
                    generation,
                    count: Number(upload?.count) || 0,
                    kind: upload?.kind || "attachment",
                },
            });
        }
    }

    isPromptUploadInFlight(sessionId) {
        return selectPromptUploadInFlight(this.getState(), sessionId || null);
    }

    hasPromptUploadIntent(sessionId) {
        return this.isPromptUploadInFlight(sessionId);
    }

    async reservePromptArtifactFilenames(sessionId, files) {
        this._knownPromptArtifactNames ||= new Map();
        this._reservedPromptArtifactNames ||= new Map();
        const known = this._knownPromptArtifactNames.get(sessionId) || new Set();
        const reserved = this._reservedPromptArtifactNames.get(sessionId) || new Set();
        this._knownPromptArtifactNames.set(sessionId, known);
        this._reservedPromptArtifactNames.set(sessionId, reserved);

        for (const entry of this.getState().files.bySessionId?.[sessionId]?.entries || []) {
            if (entry?.filename) known.add(String(entry.filename));
        }
        if (typeof this.transport.listArtifacts === "function") {
            try {
                for (const entry of await this.transport.listArtifacts(sessionId) || []) {
                    if (entry?.filename) known.add(String(entry.filename));
                }
            } catch {
                // Upload still has server-side error handling; cached names and
                // in-flight reservations prevent collisions visible to this client.
            }
        }

        const used = new Set([...known, ...reserved]);
        return files.map((file) => {
            const filename = nextPromptArtifactFilename(file.name, used);
            reserved.add(filename);
            return { file, filename };
        });
    }

    reserveNextPromptArtifactFilename(sessionId, originalFilename) {
        this._knownPromptArtifactNames ||= new Map();
        this._reservedPromptArtifactNames ||= new Map();
        const known = this._knownPromptArtifactNames.get(sessionId) || new Set();
        const reserved = this._reservedPromptArtifactNames.get(sessionId) || new Set();
        this._knownPromptArtifactNames.set(sessionId, known);
        this._reservedPromptArtifactNames.set(sessionId, reserved);
        const filename = nextPromptArtifactFilename(originalFilename, new Set([...known, ...reserved]));
        reserved.add(filename);
        return filename;
    }

    releasePromptArtifactFilename(sessionId, filename, { committed = false } = {}) {
        this._reservedPromptArtifactNames?.get(sessionId)?.delete(filename);
        if (committed) {
            const known = this._knownPromptArtifactNames?.get(sessionId) || new Set();
            known.add(filename);
            this._knownPromptArtifactNames?.set(sessionId, known);
        }
    }

    getPromptAttachments() {
        const attachments = this.getState().ui.promptAttachments;
        return Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    }

    setPromptAttachments(attachments) {
        this.dispatch({
            type: "ui/promptAttachments",
            attachments: Array.isArray(attachments) ? attachments : [],
        });
        this.updateComposerDefaultDraftOwnership();
    }

    getSessionOutbox(sessionId) {
        if (!sessionId) return [];
        const items = this.getState().outbox?.bySessionId?.[sessionId];
        return Array.isArray(items) ? items.filter(Boolean) : [];
    }

    setSessionOutboxItems(sessionId, items) {
        if (!sessionId) return;
        const previous = this.getSessionOutbox(sessionId);
        this.dispatch({
            type: "outbox/setSessionItems",
            sessionId,
            items: Array.isArray(items) ? items : [],
        });
        this.keepSentPrompts(sessionId, previous);
    }

    /** Keep the waiting prompts where the next page of this tab finds them. */
    keepSentPrompts(sessionId, previous) {
        const kept = this.sentPrompts;
        if (!kept) return;
        const owner = this._sentPromptOwner();
        const waiting = this.getSessionOutbox(sessionId).filter((item) => WAITING_PROMPT_PHASES.has(item.phase));
        for (const item of previous) {
            if (!waiting.some((candidate) => candidate.id === item.id)) kept.remove(owner, sessionId, item.id);
        }
        for (const item of waiting) {
            if (!previous.includes(item)) kept.put(owner, sessionId, item);
        }
    }

    /**
     * Show the prompts again that waited when an earlier page of this tab
     * ended. Call it after the history load: a receipt in the history settles
     * its prompt at once. One whose send was tried and got no answer is
     * `unconfirmed`: the server may hold it, and may have forgotten its message
     * id, so only the user can decide to send it again.
     */
    restoreSentPrompts(sessionId) {
        const kept = this.sentPrompts;
        if (!kept || !sessionId) return;
        const current = this.getSessionOutbox(sessionId);
        const restored = kept.list(this._sentPromptOwner(), sessionId)
            .filter((item) => !current.some((held) => held.id === item.id))
            .map((item) => (item.phase === "pending"
                ? { ...item, unconfirmed: item.attempted === true }
                // A cancel or a steer under way settles by its own event.
                : { ...item, phase: "queued" }));
        if (restored.length === 0) return;
        this.batch(() => {
            this.setSessionOutboxItems(sessionId, [...restored, ...current]);
            for (const event of this.getState().history.bySessionId.get(sessionId)?.events || []) {
                this.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
            }
        });
        for (const item of restored) this.scheduleOutboxRecheck(sessionId, item.id);
        this.maybeFlushQueuedOutbox(sessionId);
    }

    _sentPromptOwner() {
        return ownerKeyForPrincipal(this.getState().auth?.principal) || "";
    }

    buildOutboxItem(prompt, phase = "pending") {
        const id = `msg:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
        const normalizedPhase = phase === "queued" || phase === "cancelling" ? phase : "pending";
        return {
            id,
            text: String(prompt || ""),
            createdAt: Date.now(),
            phase: normalizedPhase,
            attempted: false,
            clientMessageIds: [id],
        };
    }

    getPendingOutboxItems(sessionId) {
        return this.getSessionOutbox(sessionId).filter((item) => item?.phase === "pending" && !item.unconfirmed);
    }

    getQueuedOutboxItems(sessionId) {
        return this.getSessionOutbox(sessionId).filter((item) => item?.phase === "queued");
    }

    getNavigableOutboxItems(sessionId) {
        return this.getSessionOutbox(sessionId).filter((item) => (
            item?.phase === "pending" || item?.phase === "queued" || item?.phase === "cancelling"
        ));
    }

    getEditableOutboxItems(sessionId) {
        // Attempted envelopes are immutable because the server may already
        // have accepted their IDs even when the client saw a transport error.
        return this.getPendingOutboxItems(sessionId).filter((item) => item?.attempted !== true);
    }

    getPromptEditSessionMatch(sessionId = this.getState().sessions.activeSessionId) {
        const promptEdit = this.getState().ui.promptEdit;
        return promptEdit?.sessionId === sessionId ? promptEdit : null;
    }

    enterPendingPromptEdit(sessionId, itemId) {
        if (!sessionId || !itemId) return false;
        if (this.hasPromptUploadIntent(sessionId)) {
            this.setSessionStatus(sessionId, "Wait for the attachment upload to finish before editing queued messages");
            return false;
        }
        const navigableItems = this.getNavigableOutboxItems(sessionId);
        const item = navigableItems.find((candidate) => candidate.id === itemId);
        if (!item) return false;

        const currentUi = this.getState().ui;
        const existingEdit = this.getPromptEditSessionMatch(sessionId);
        const promptEdit = existingEdit
            ? { ...existingEdit, itemId, phase: item.phase }
            : {
                sessionId,
                itemId,
                phase: item.phase,
                draftPrompt: currentUi.prompt,
                draftCursor: currentUi.promptCursor,
                draftAttachments: Array.isArray(currentUi.promptAttachments)
                    ? currentUi.promptAttachments
                    : [],
            };

        this.dispatch({ type: "ui/promptEdit", promptEdit });
        this.setPrompt(item.text, item.text.length);
        this.setPromptAttachments([]);
        this.setFocus(FOCUS_REGIONS.PROMPT);
        return true;
    }

    exitPendingPromptEdit({ restoreDraft = true } = {}) {
        const promptEdit = this.getState().ui.promptEdit;
        if (!promptEdit) return false;

        this.dispatch({
            type: "ui/promptEdit",
            promptEdit: null,
            restoreDraft: restoreDraft
                ? {
                    prompt: promptEdit.draftPrompt || "",
                    promptCursor: Number.isFinite(promptEdit.draftCursor)
                        ? promptEdit.draftCursor
                        : String(promptEdit.draftPrompt || "").length,
                    attachments: Array.isArray(promptEdit.draftAttachments)
                        ? promptEdit.draftAttachments
                        : [],
                }
                : null,
        });
        return true;
    }

    selectPreviousPendingPrompt(sessionId = this.getState().sessions.activeSessionId) {
        if (this.hasPromptUploadIntent(sessionId)) {
            this.setSessionStatus(sessionId, "Wait for the attachment upload to finish before editing queued messages");
            return false;
        }
        const navigableItems = this.getNavigableOutboxItems(sessionId);
        if (navigableItems.length === 0) return false;

        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        if (!promptEdit) {
            return this.enterPendingPromptEdit(sessionId, navigableItems[navigableItems.length - 1].id);
        }

        const currentIndex = navigableItems.findIndex((item) => item.id === promptEdit.itemId);
        if (currentIndex <= 0) return false;
        return this.enterPendingPromptEdit(sessionId, navigableItems[currentIndex - 1].id);
    }

    selectNextPendingPrompt(sessionId = this.getState().sessions.activeSessionId) {
        if (this.hasPromptUploadIntent(sessionId)) {
            this.setSessionStatus(sessionId, "Wait for the attachment upload to finish before editing queued messages");
            return false;
        }
        const navigableItems = this.getNavigableOutboxItems(sessionId);
        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        if (!promptEdit) return false;

        const currentIndex = navigableItems.findIndex((item) => item.id === promptEdit.itemId);
        if (currentIndex === -1 || currentIndex >= navigableItems.length - 1) {
            return this.exitPendingPromptEdit({ restoreDraft: true });
        }

        return this.enterPendingPromptEdit(sessionId, navigableItems[currentIndex + 1].id);
    }

    async cancelSelectedOutboxPrompt() {
        const promptEdit = this.getState().ui.promptEdit;
        if (!promptEdit?.sessionId || !promptEdit?.itemId) return false;

        const currentItems = this.getSessionOutbox(promptEdit.sessionId);
        const currentItem = currentItems.find((item) => item.id === promptEdit.itemId);
        if (!currentItem) return false;
        if (currentItem.phase === "cancelling") {
            this.exitPendingPromptEdit({ restoreDraft: true });
            return false;
        }

        const cancelled = await this.cancelOutboxItem(promptEdit.sessionId, promptEdit.itemId);
        if (!cancelled) return false;

        this.exitPendingPromptEdit({ restoreDraft: true });
        return true;
    }

    cancelSelectedPendingPrompt() {
        const promptEdit = this.getState().ui.promptEdit;
        if (!promptEdit?.sessionId || !promptEdit?.itemId) return false;

        const currentItems = this.getSessionOutbox(promptEdit.sessionId);
        const currentItem = currentItems.find((item) => item.id === promptEdit.itemId && item.phase === "pending");
        if (!currentItem) return false;

        const nextItems = currentItems.filter((item) => item.id !== promptEdit.itemId);
        this.setSessionOutboxItems(promptEdit.sessionId, nextItems);

        this.exitPendingPromptEdit({ restoreDraft: true });

        this.dispatch({ type: "ui/status", text: "Cancelled pending prompt" });
        return true;
    }

    /**
     * Cancel an outbox item by id. Pending (○) items are removed locally and
     * also send a best-effort durable cancel tombstone to cover the race where
     * the portal has already merged them into an enqueue. Queued (✓) items move
     * to cancelling (x) while the durable cancel tombstone is sent through the
     * transport so the orchestration can drop the message before the LLM sees
     * it. The row disappears only after runtime confirms.
     *
     * Idempotent: if the durable cancel races the orchestration consuming the
     * message, the tombstone is a no-op on the runtime side.
     */
    async cancelOutboxItem(sessionId, itemId) {
        if (!sessionId || !itemId) return false;
        const items = this.getSessionOutbox(sessionId);
        const item = items.find((candidate) => candidate.id === itemId);
        if (!item) return false;
        // A message being converted waits for its steer's answer.
        if (item.phase === "cancelling" || item.phase === "steering") return false;

        if (this.getPromptEditSessionMatch(sessionId)?.itemId === itemId) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }

        if (item.phase === "undelivered") {
            this.setSessionOutboxItems(sessionId, items.filter((candidate) => candidate.id !== itemId));
            this.dispatch({ type: "ui/status", text: "Dismissed undelivered prompt" });
            return true;
        }

        const ids = Array.isArray(item.clientMessageIds) && item.clientMessageIds.length > 0
            ? item.clientMessageIds
            : [item.id];

        if (item.phase === "queued") {
            this.setSessionOutboxItems(sessionId, items.map((candidate) => (
                candidate.id === itemId ? { ...candidate, phase: "cancelling", convertNotice: null } : candidate
            )));
            if (typeof this.transport?.cancelPendingMessage === "function") {
                try {
                    await this.transport.cancelPendingMessage(sessionId, ids);
                    this.dispatch({ type: "ui/status", text: "Cancelling queued prompt" });
                } catch (error) {
                    // Restore the item so the user can retry the cancel.
                    this.setSessionOutboxItems(sessionId, items);
                    this.dispatch({ type: "ui/status", text: error?.message || String(error) });
                    return false;
                }
            } else {
                this.dispatch({ type: "ui/status", text: "Queued prompt marked cancelling (local only — transport has no cancel)" });
            }
        } else {
            const remainingItems = items.filter((candidate) => candidate.id !== itemId);
            this.setSessionOutboxItems(sessionId, remainingItems);
            if (typeof this.transport?.cancelPendingMessage === "function") {
                try {
                    await this.transport.cancelPendingMessage(sessionId, ids);
                } catch {
                    // Pending cancels are local-first. A failed tombstone only
                    // matters if the item was already being merged into a
                    // durable enqueue, and the user can still cancel the merged
                    // queued item if it appears.
                }
            }
            this.dispatch({ type: "ui/status", text: "Cancelled pending prompt" });
        }
        return true;
    }

    /**
     * Convenience: cancel the most recently queued (durable) outbox item.
     * Used by hosts to give the user a single-keystroke way to cancel the
     * latest queued prompt without first navigating to it.
     */
    async cancelLatestQueuedOutbox(sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId) return false;
        const queued = this.getQueuedOutboxItems(sessionId);
        if (queued.length === 0) return false;
        const target = queued[queued.length - 1];
        return await this.cancelOutboxItem(sessionId, target.id);
    }

    queuePromptInOutbox(sessionId, prompt, extras = null) {
        const item = this.buildOutboxItem(prompt, "pending");
        if (Array.isArray(extras?.attachments) && extras.attachments.length > 0) {
            item.attachments = extras.attachments;
        }
        this.setSessionOutboxItems(sessionId, [...this.getSessionOutbox(sessionId), item]);
        return item;
    }

    /**
     * Stage image files (paste / drop / picker) as pending prompt attachments.
     * Client-side pre-validation only — the API edge re-validates on send.
     * Returns { accepted, rejected: [{name, reason}] } for UI feedback.
     */
    addPendingImageFiles(files, { suppressStatus = false, sessionId = null } = {}) {
        const sourceSessionId = sessionId || this.getPromptDraftSessionId();
        if (this.getState().ui.promptEdit) {
            this.setSessionStatus(
                sourceSessionId,
                "Finish editing the selected queued message before attaching files",
            );
            return { accepted: 0, rejected: [] };
        }
        const incoming = Array.from(files || []).filter(Boolean);
        const current = this.getPromptAttachments();
        const existingImages = current.filter((a) => a?.kind === "image");
        const accepted = [];
        const rejected = [];
        for (const file of incoming) {
            const contentType = classifyPromptImageContentType(file);
            if (!contentType) {
                rejected.push({ name: file.name || "image", reason: "unsupported type" });
                continue;
            }
            if ((Number(file.size) || 0) > IMAGE_PROMPT_ATTACHMENT_MAX_BYTES) {
                rejected.push({ name: file.name || "image", reason: "over 4 MB" });
                continue;
            }
            if (existingImages.length + accepted.length >= IMAGE_PROMPT_ATTACHMENT_MAX_COUNT) {
                rejected.push({ name: file.name || "image", reason: `max ${IMAGE_PROMPT_ATTACHMENT_MAX_COUNT} images` });
                continue;
            }
            accepted.push({
                kind: "image",
                file,
                filename: String(file.name || "image"),
                contentType,
                sizeBytes: Number(file.size) || 0,
            });
        }
        if (accepted.length > 0) {
            this.setPromptAttachments([...current, ...accepted]);
        }
        if (rejected.length > 0 && !suppressStatus) {
            this.setSessionStatus(
                sourceSessionId,
                `Skipped ${rejected.map((r) => `${r.name} (${r.reason})`).join(", ")}`,
            );
        }
        return { accepted: accepted.length, rejected };
    }

    /**
     * Stage an already-uploaded raster artifact as a prompt image attachment
     * (uploaded:true entries skip re-upload at send). Returns whether staged.
     * Shared by the host upload modal and clipboard paste.
     */
    stageUploadedImageAttachment(result, sessionId) {
        const contentType = String(result?.contentType || "").toLowerCase();
        if (!IMAGE_PROMPT_ATTACHMENT_TYPES.has(contentType)) return false;
        if ((Number(result?.sizeBytes) || 0) > IMAGE_PROMPT_ATTACHMENT_MAX_BYTES) return false;
        const stagedImages = this.getPromptAttachments().filter((a) => a?.kind === "image");
        if (stagedImages.length >= IMAGE_PROMPT_ATTACHMENT_MAX_COUNT) return false;
        this.setPromptAttachments([
            ...this.getPromptAttachments(),
            {
                kind: "image",
                uploaded: true,
                sessionId,
                filename: result.filename,
                contentType,
                sizeBytes: Number(result?.sizeBytes) || 0,
            },
        ]);
        return true;
    }

    /**
     * Read an image off the OS clipboard when supported by the transport,
     * upload it as a session artifact, and stage it on the next message.
     */
    async pasteImageFromClipboard() {
        const sourceSessionId = this.getPromptDraftSessionId();
        if (this.getState().ui.promptEdit) {
            this.setSessionStatus(
                sourceSessionId,
                "Finish editing the selected queued message before attaching files",
            );
            return false;
        }
        if (typeof this.transport.captureClipboardImage !== "function"
            || typeof this.transport.uploadArtifactFromPath !== "function") {
            this.dispatch({ type: "ui/status", text: "Clipboard image paste is not supported by this transport" });
            return false;
        }
        let capture = null;
        try {
            capture = await this.transport.captureClipboardImage();
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Clipboard read failed: ${error?.message || error}` });
            return false;
        }
        if (!capture?.path) {
            this.dispatch({ type: "ui/status", text: "No image on the clipboard" });
            return false;
        }
        this.dispatch({ type: "ui/status", text: "Attaching clipboard image..." });
        try {
            const sessionId = this.getPromptDraftSessionId() || await this.ensurePromptAttachmentSessionId();
            const upload = await this.transport.uploadArtifactFromPath(sessionId, capture.path);
            const result = await this.finalizeArtifactUpload(upload, { sessionId, suppressStatus: true });
            if (this.stageUploadedImageAttachment(result, sessionId)) {
                this.dispatch({ type: "ui/status", text: `Clipboard image attached to your next message (${result.filename})` });
                return true;
            }
            this.dispatch({ type: "ui/status", text: `Uploaded ${result.filename} (not attachable: type/size/count limit)` });
            return false;
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Clipboard image attach failed: ${error?.message || error}` });
            return false;
        }
    }

    removePendingImageAttachment(index) {
        const current = this.getPromptAttachments();
        const images = current.filter((a) => a?.kind === "image");
        const target = images[index];
        if (!target) return;
        this.setPromptAttachments(current.filter((a) => a !== target));
    }

    /**
     * Upload staged image attachments as session artifacts and return send
     * refs. Filenames are derived from the outbox client-message id so a
     * retry overwrites the same artifact instead of duplicating it.
     * Entries staged from an already-uploaded artifact (host attach-by-path,
     * marked uploaded:true with no File) skip the upload and ref directly.
     */
    async uploadPendingImageAttachments(sessionId, images, clientMessageId) {
        const refs = [];
        const idStem = String(clientMessageId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, "").slice(-24) || "img";
        let uploadIndex = 0;
        for (const image of images) {
            if (!image.file) {
                if (image.uploaded && image.filename) refs.push({ filename: image.filename });
                continue;
            }
            uploadIndex += 1;
            const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[image.contentType] || "png";
            const filename = `attach-${idStem}-${uploadIndex}.${ext}`;
            await this.transport.uploadArtifactFromFile(sessionId, image.file, filename);
            refs.push({ filename });
        }
        return refs;
    }

    acknowledgeOutboxPrompt(sessionId, promptText, clientMessageId = null) {
        if (!sessionId) return false;
        const items = this.getSessionOutbox(sessionId);

        // Prefer exact id match if the durable event carried our clientMessageId.
        // A message being converted (steering) is cleared only by its exact id.
        if (clientMessageId) {
            const idMatchIndex = items.findIndex((item) => (
                (item?.phase === "pending" || item?.phase === "queued" || item?.phase === "cancelling" || item?.phase === "steering" || item?.phase === "undelivered")
                && Array.isArray(item.clientMessageIds)
                && item.clientMessageIds.includes(clientMessageId)
            ));
            if (idMatchIndex !== -1) {
                const matchedItem = items[idMatchIndex];
                this.setSessionOutboxItems(sessionId, items.filter((_, i) => i !== idMatchIndex));
                if (this.getPromptEditSessionMatch(sessionId)?.itemId === matchedItem?.id) {
                    this.exitPendingPromptEdit({ restoreDraft: true });
                }
                return true;
            }
        }

        // Fall back to text match for backward compatibility while clientMessageId
        // hasn't been plumbed through every layer yet.
        const normalizedPrompt = normalizeOutboxPromptText(promptText);
        if (!normalizedPrompt) return false;
        const textMatchIndex = items.findIndex((item) => (
            (item?.phase === "pending" || item?.phase === "queued" || item?.phase === "cancelling")
            && normalizeOutboxPromptText(item.text) === normalizedPrompt
        ));
        if (textMatchIndex === -1) return false;

        const matchedItem = items[textMatchIndex];
        this.setSessionOutboxItems(sessionId, items.filter((_, i) => i !== textMatchIndex));
        if (this.getPromptEditSessionMatch(sessionId)?.itemId === matchedItem?.id) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }
        return true;
    }

    /**
     * Self-heal for a queued item whose receipt this controller never saw: one
     * re-read after OUTBOX_RECHECK_MS while the item is still queued. Bounded:
     * one timer per dispatched envelope, cleared by stop().
     */
    scheduleOutboxRecheck(sessionId, itemId) {
        if (!this._outboxRecheckTimers) this._outboxRecheckTimers = new Set();
        const timer = setTimeout(() => {
            this._outboxRecheckTimers.delete(timer);
            const item = this.getSessionOutbox(sessionId).find((entry) => entry.id === itemId);
            if (item?.phase === "queued" || item?.unconfirmed) this.recheckOutboxReceipts(sessionId).catch(() => {});
        }, OUTBOX_RECHECK_MS);
        timer.unref?.();
        this._outboxRecheckTimers.add(timer);
    }

    /**
     * Re-read the session's latest receipts and reconcile the outbox by exact
     * client message id. The receipt of a waiting prompt joins the transcript
     * first, so the prompt moves there from the strip.
     */
    async recheckOutboxReceipts(sessionId) {
        if (!sessionId || typeof this.transport.getSessionEventsBefore !== "function") return;
        const rows = await this.transport.getSessionEventsBefore(
            sessionId, Number.MAX_SAFE_INTEGER, OUTBOX_RECHECK_LIMIT, OUTBOX_RECEIPT_EVENT_TYPES,
        );
        if (this._stopped) return;
        const receipts = Array.isArray(rows) ? rows : [];
        const waiting = new Set(this.getSessionOutbox(sessionId).flatMap((item) => item.clientMessageIds || []));
        this.batch(() => {
            this.showReceipts(sessionId, receipts.filter((event) => event.eventType !== "pending_messages.cancelled"
                && [event.data?.clientMessageIds, event.data?.clientMessageId].flat().some((id) => waiting.has(id))));
            for (const event of receipts) this.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
        });
        if (this._unreadEvents.get(sessionId)?.failed) {
            await this.syncSessionEvents(sessionId, { maxPages: CATCH_UP_SYNC_PAGES });
        }
    }

    /**
     * Put receipts that were read apart from the history into the transcript.
     * The events before them may be unread: that is noted, so the next sync
     * starts there and fills the hole.
     */
    showReceipts(sessionId, receipts) {
        for (const event of receipts) {
            const history = this.getState().history.bySessionId.get(sessionId);
            const seqs = (history?.events || []).map((loaded) => loaded.seq).filter(Number.isFinite);
            const beforeWindow = event.seq < seqs[0];
            // The user scrolls up to one that older pages will bring.
            if (seqs.includes(event.seq) || (beforeWindow && history.hasOlderEvents)) continue;
            const after = seqs.findLast((seq) => seq < event.seq) ?? (beforeWindow ? event.seq : 0);
            this._unreadEvents.set(sessionId, {
                after: Math.min(after, this._unreadEvents.get(sessionId)?.after ?? after), failed: true });
            const merged = mergeHistoryEvents(history, [event]);
            this.dispatch({ type: "history/set", sessionId, history: preserveNativeTaskProgress(
                beforeWindow ? { ...merged, hasOlderEvents: true } : merged, history, sessionId) });
        }
    }

    acknowledgeCancelledOutboxPrompt(sessionId, clientMessageIds = []) {
        if (!sessionId) return false;
        const ids = new Set((clientMessageIds || []).filter((id) => typeof id === "string" && id));
        if (ids.size === 0) return false;

        const items = this.getSessionOutbox(sessionId);
        // The orchestration dropped the message: a cancel, or a conversion to
        // a delivered steer. Whatever the local phase, it will never run.
        const nextItems = items.filter((item) => {
            if (item?.phase === "pending") return true;
            const itemIds = Array.isArray(item.clientMessageIds) ? item.clientMessageIds : [item.id];
            return !itemIds.some((id) => ids.has(id));
        });
        if (nextItems.length === items.length) return false;

        const removedIds = new Set(items
            .filter((item) => !nextItems.some((nextItem) => nextItem.id === item.id))
            .map((item) => item.id));
        this.setSessionOutboxItems(sessionId, nextItems);
        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        if (promptEdit && removedIds.has(promptEdit.itemId)) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }
        return true;
    }

    markUndeliveredOutboxPrompt(sessionId, event, { exact = false } = {}) {
        if (!sessionId || !event) return false;
        const overflow = normalizeFifoOverflowData(event.data);
        if (overflow.clientMessageIds.length === 0) return false;
        const ids = new Set(overflow.clientMessageIds);
        const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : null;
        const overflowNotice = {
            reasons: overflow.reasons,
            maxItemBytes: overflow.maxItemBytes,
            seq,
        };
        const items = this.getSessionOutbox(sessionId);
        let changed = false;
        const changedIds = new Set();
        const nextItems = items.map((item) => {
            const itemIds = Array.isArray(item?.clientMessageIds) && item.clientMessageIds.length > 0
                ? item.clientMessageIds
                : (item?.id ? [item.id] : []);
            if (!itemIds.some((id) => ids.has(id))) return item;
            const sameNotice = item.phase === "undelivered"
                && item.overflowNotice?.seq === overflowNotice.seq
                && item.overflowNotice?.maxItemBytes === overflowNotice.maxItemBytes
                && JSON.stringify(item.overflowNotice?.reasons || []) === JSON.stringify(overflowNotice.reasons);
            if (sameNotice) return item;
            changed = true;
            changedIds.add(item.id);
            return {
                ...item,
                phase: "undelivered",
                convert: null,
                convertNotice: null,
                overflowNotice,
            };
        });
        if (!changed) return false;
        this.setSessionOutboxItems(sessionId, nextItems);
        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        if (promptEdit && changedIds.has(promptEdit.itemId)) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }
        if (!exact && sessionId === this.getState().sessions.activeSessionId) {
            this.dispatch({ type: "ui/status", text: `Not delivered: ${formatFifoOverflowItemNotice(overflowNotice)}` });
        }
        return true;
    }

    scheduleOutboxDispatch(sessionId) {
        if (!sessionId) return;
        if (!this._outboxDispatchTimers) this._outboxDispatchTimers = new Map();
        if (this._outboxDispatchTimers.has(sessionId)) return;
        // Microtask + small delay so multiple synchronous sends coalesce into
        // one merged durable enqueue. The merge window is intentionally tiny
        // (~10ms) so the user never feels latency on a single send.
        const timer = setTimeout(() => {
            this._outboxDispatchTimers.delete(sessionId);
            this.dispatchPendingOutbox(sessionId).catch(() => {});
        }, 10);
        this._outboxDispatchTimers.set(sessionId, timer);
    }

    async dispatchPendingOutbox(sessionId) {
        if (!sessionId) return false;
        // Yield once so any other `sendPrompt()` calls firing in the same tick
        // get a chance to enqueue their pending items before we snapshot the
        // pending set. This is what gives "two concurrent sends merge into a
        // single durable enqueue" its semantics. Sequential `await sendPrompt`
        // calls are not affected — by the time the next one runs, the first
        // dispatch has already completed.
        await Promise.resolve();

        const existing = this.outboxFlushPromises.get(sessionId);
        if (existing) {
            // An enqueue is already in flight; the current pending items will
            // be picked up by the next dispatch after it resolves.
            await existing.catch(() => {});
            // Re-arm if more pending items have arrived since.
            if (this.getPendingOutboxItems(sessionId).length > 0) {
                this.scheduleOutboxDispatch(sessionId);
            }
            return false;
        }

        const allPendingItems = this.getPendingOutboxItems(sessionId);
        const attemptedItem = allPendingItems.find((item) => item?.attempted === true);
        const pendingItems = attemptedItem
            ? [attemptedItem]
            : allPendingItems.filter((item) => item?.attempted !== true);
        if (pendingItems.length === 0) return false;

        // Merge all current pending items into a single durable envelope.
        // Each contributing client message id is preserved on the merged item
        // so durable acknowledgement and (later) durable cancel can address
        // individual original messages even after merging.
        const mergedClientMessageIds = pendingItems.flatMap((item) => (
            Array.isArray(item.clientMessageIds) && item.clientMessageIds.length > 0
                ? item.clientMessageIds
                : [item.id]
        ));
        const mergedText = pendingItems.map((item) => String(item.text || "")).join("\n\n");
        const mergedAttachments = pendingItems.flatMap((item) => (
            Array.isArray(item.attachments) ? item.attachments : []
        ));
        const mergedItem = {
            id: pendingItems[0].id,
            text: mergedText,
            createdAt: pendingItems[0].createdAt || Date.now(),
            phase: "pending",
            attempted: true,
            clientMessageIds: mergedClientMessageIds,
            ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        };
        const pendingIdSet = new Set(pendingItems.map((item) => item.id));
        const otherItems = this.getSessionOutbox(sessionId).filter((item) => !pendingIdSet.has(item.id));
        this.setSessionOutboxItems(sessionId, [...otherItems, mergedItem]);

        // If the user was editing one of the merged items, exit edit mode —
        // the merged item is now a single envelope.
        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        if (promptEdit && pendingIdSet.has(promptEdit.itemId)) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }

        const promise = (async () => {
            await this.transport.sendMessage(sessionId, mergedItem.text, {
                enqueueOnly: true,
                clientMessageIds: mergedItem.clientMessageIds,
                ...(Array.isArray(mergedItem.attachments) && mergedItem.attachments.length > 0
                    ? { attachments: mergedItem.attachments }
                    : {}),
            });

            // Promote pending → queued for the merged item (only if it has not
            // already been marked undelivered/rejected by a fast overflow event).
            const items = this.getSessionOutbox(sessionId);
            const updated = items.map((item) => (
                item.id === mergedItem.id && item.phase === "pending" ? { ...item, phase: "queued" } : item
            ));
            this.setSessionOutboxItems(sessionId, updated);
            this.scheduleOutboxRecheck(sessionId, mergedItem.id);

            this.syncSessionEvents(sessionId).catch(() => {});
            this.scheduleSessionsRefresh(250);
            return true;
        })().catch((error) => {
            const authRefused = error?.code === "FORBIDDEN" || error?.code === "UNAUTHORIZED"
                || error?.status === 403 || error?.status === 401;
            const items = this.getSessionOutbox(sessionId);
            if (authRefused) {
                // Authorization refusals are terminal — retrying can't succeed.
                // Mark the envelope rejected (renders as the red ✗, same as a
                // cancelled send) and drop it shortly after instead of leaving
                // a forever-pending item.
                const rejected = items.map((item) => (
                    item.id === mergedItem.id && item.phase === "pending" ? { ...item, phase: "rejected" } : item
                ));
                this.setSessionOutboxItems(sessionId, rejected);
                setTimeout(() => {
                    const current = this.getSessionOutbox(sessionId);
                    const remaining = current.filter((item) => !(item.id === mergedItem.id && item.phase === "rejected"));
                    if (remaining.length !== current.length) {
                        this.setSessionOutboxItems(sessionId, remaining);
                    }
                }, 6000);
            } else {
                // Transient failure: preserve the exact attempted envelope.
                // Re-merging it with fresh messages could make server-side
                // duplicate suppression drop the fresh content too.
                const reverted = items.map((item) => (
                    item.id === mergedItem.id && item.phase === "pending" ? { ...mergedItem, phase: "pending", attempted: true } : item
                ));
                this.setSessionOutboxItems(sessionId, reverted);
            }
            this.dispatch({
                type: "ui/status",
                text: error?.message || String(error),
            });
            throw error;
        }).finally(() => {
            this.outboxFlushPromises.delete(sessionId);
            // If new pending items arrived during the in-flight enqueue, dispatch them.
            if (this.getPendingOutboxItems(sessionId).length > 0) {
                this.scheduleOutboxDispatch(sessionId);
            }
        });

        this.outboxFlushPromises.set(sessionId, promise);
        return await promise;
    }

    // Backwards-compatible alias kept for any callers that still reference
    // the old flushQueuedOutbox name. The new model dispatches pending →
    // queued automatically; an explicit flush just forces the next dispatch.
    async flushQueuedOutbox(sessionId) {
        return await this.dispatchPendingOutbox(sessionId);
    }

    maybeFlushQueuedOutbox(sessionId) {
        if (!sessionId) return false;
        if (this.getPendingOutboxItems(sessionId).length === 0) return false;
        this.scheduleOutboxDispatch(sessionId);
        return true;
    }

    getPromptReferenceContext() {
        const state = this.getState();
        return extractPromptReferenceContext(state.ui.prompt, state.ui.promptCursor);
    }

    acceptPromptReferenceAutocomplete() {
        const context = this.getPromptReferenceContext();
        if (!context) return false;
        if (context.kind === "sessions") {
            return this.acceptSessionPromptReference(context);
        }
        return this.acceptArtifactPromptReference(context);
    }

    acceptArtifactPromptReference(context = this.getPromptReferenceContext()) {
        if (!context || context.kind !== "artifacts") return false;

        const state = this.getState();
        const selectedItem = selectSelectedFileBrowserItem(state);
        const sessionId = selectedItem?.sessionId || state.sessions.activeSessionId || null;
        const filename = selectedItem?.filename || null;
        if (!sessionId || !filename) return false;

        const token = buildPromptAttachmentToken(filename);
        const insertion = replacePromptReferenceContext(state.ui.prompt, context, token);
        const previousAttachments = this.getPromptAttachments();
        const existingAttachmentIndex = previousAttachments.findIndex((attachment) => (
            attachment?.sessionId === sessionId
            && attachment?.filename === filename
        ));
        const nextAttachment = {
            ...(existingAttachmentIndex >= 0 ? previousAttachments[existingAttachmentIndex] : {}),
            id: `${sessionId}/${filename}`,
            sessionId,
            filename,
            resolvedPath: filename,
            token,
        };
        const nextAttachments = existingAttachmentIndex >= 0
            ? previousAttachments.map((attachment, index) => (index === existingAttachmentIndex ? nextAttachment : attachment))
            : [...previousAttachments, nextAttachment];

        this.setPrompt(insertion.prompt, insertion.cursor);
        this.setPromptAttachments(nextAttachments);
        this.setFocus(FOCUS_REGIONS.PROMPT);
        this.dispatch({ type: "ui/status", text: `Attached ${filename}` });
        return true;
    }

    acceptSessionPromptReference(context = this.getPromptReferenceContext()) {
        if (!context || context.kind !== "sessions") return false;

        const state = this.getState();
        const sessionRows = selectSessionRows(state);
        const targetRow = sessionRows[0] || null;
        const targetSession = targetRow?.sessionId
            ? state.sessions.byId[targetRow.sessionId] || null
            : null;
        if (!targetSession?.sessionId) return false;

        const referenceText = buildPromptSessionReferenceText(targetSession);
        const insertion = replacePromptReferenceContext(state.ui.prompt, context, referenceText);
        this.setPrompt(insertion.prompt, insertion.cursor);
        this.setFocus(FOCUS_REGIONS.PROMPT);
        this.dispatch({
            type: "ui/status",
            text: `Referenced session ${shortSessionIdValue(targetSession.sessionId)}`,
        });
        return true;
    }

    setSessionFilterQuery(query = "") {
        this.dispatch({
            type: "sessions/filterQuery",
            query: String(query || ""),
        });
    }

    openSessionOwnerFilter() {
        const state = this.getState();
        const items = buildSessionOwnerFilterItems(state);
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionOwnerFilter",
                title: "Session Filter",
                previousFocus: state.ui.focusRegion,
                selectedIndex: 0,
                items,
            },
        });
        this.dispatch({
            type: "ui/status",
            text: "Up/Down choose entry · Space toggle · Esc close",
        });
    }

    toggleSessionOwnerFilter(index = null) {
        const state = this.getState();
        const modal = state.ui.modal;
        if (!modal || modal.type !== "sessionOwnerFilter") return;
        const selectedIndex = index == null
            ? Math.max(0, Number(modal.selectedIndex) || 0)
            : Math.max(0, Number(index) || 0);
        const item = modal.items?.[selectedIndex];
        if (!item) return;
        const nextFilter = toggleOwnerFilterItem(state.sessions.ownerFilter, item, state.auth?.principal);
        this.dispatch({
            type: "sessions/ownerFilter",
            filter: nextFilter,
        });
        this.dispatch({
            type: "ui/modalSelection",
            index: selectedIndex,
        });
        this.dispatch({
            type: "ui/status",
            text: `Session filter updated: ${item.label || item.id || "selection"}`,
        });
    }

    // Keep the open Session Filter modal's entry list in sync with the live
    // session set. The item list is snapshotted into modal.items at open time
    // (it must be — the shared keyboard-nav handler indexes into it), but the
    // periodic catalog refresh mutates owners underneath it: a user whose first
    // session arrives after the modal opened would otherwise never see their
    // owner bucket without reopening. Rebuild in place, preserving the
    // highlighted row by its stable id, and only when the shape actually
    // changed (so we don't churn the modal on every 4s refresh).
    refreshOpenSessionOwnerFilterModal() {
        const state = this.getState();
        const modal = state.ui.modal;
        if (!modal || modal.type !== "sessionOwnerFilter") return;
        const nextItems = buildSessionOwnerFilterItems(state);
        const prevItems = Array.isArray(modal.items) ? modal.items : [];
        const sameShape = prevItems.length === nextItems.length
            && prevItems.every((item, i) => item?.id === nextItems[i]?.id);
        if (sameShape) return;
        const prevSelectedId = prevItems[Math.max(0, Number(modal.selectedIndex) || 0)]?.id;
        const remappedIndex = prevSelectedId != null
            ? nextItems.findIndex((item) => item.id === prevSelectedId)
            : -1;
        const nextSelectedIndex = remappedIndex >= 0
            ? remappedIndex
            : Math.max(0, Math.min(Number(modal.selectedIndex) || 0, Math.max(0, nextItems.length - 1)));
        this.dispatch({
            type: "ui/modal",
            modal: { ...modal, items: nextItems, selectedIndex: nextSelectedIndex },
        });
    }

    setFilesFilter(patch = {}) {
        this.dispatch({
            type: "files/filter",
            filter: patch,
        });
    }

    clearPromptReferenceBrowser() {
        this.promptReferenceSignature = null;
        this.promptReferenceSyncVersion += 1;
        if (this.getState().sessions.filterQuery) {
            this.setSessionFilterQuery("");
        }
        if (this.getState().files.filter?.query) {
            this.setFilesFilter({ query: "" });
        }
    }

    syncPromptReferenceBrowser() {
        const state = this.getState();
        const context = extractPromptReferenceContext(state.ui.prompt, state.ui.promptCursor);

        if (!context) {
            this.clearPromptReferenceBrowser();
            return;
        }

        if (this.promptReferenceSignature === context.signature) {
            return;
        }
        this.promptReferenceSignature = context.signature;

        if (context.kind === "sessions") {
            this.promptReferenceSyncVersion += 1;
            this.setFilesFilter({ query: "" });
            this.setSessionFilterQuery(context.query);
            return;
        }

        const sessionId = state.sessions.activeSessionId;
        this.setSessionFilterQuery("");
        this.setFilesFilter({
            scope: "selectedSession",
            query: context.query,
        });
        if (!sessionId) return;

        this.selectInspectorTab("files").catch(() => {});
        const syncVersion = ++this.promptReferenceSyncVersion;
        this.ensureFilesForScope("selectedSession").then(async () => {
            if (this.promptReferenceSyncVersion !== syncVersion) return;
            const scopedSessionIds = new Set(selectFileSessionIdsForScope(this.getState(), "selectedSession"));
            const items = selectFileBrowserItems(this.getState()).filter((item) => scopedSessionIds.has(item.sessionId));
            const nextItem = items[0] || null;
            if (!nextItem?.filename) return;
            this.dispatch({
                type: "files/select",
                sessionId: nextItem.sessionId,
                filename: nextItem.filename,
            });
            await this.ensureFilePreview(nextItem.sessionId, nextItem.filename).catch(() => {});
        }).catch(() => {});
    }

    /**
     * Review SF-D5: whether the server says workflow test mode is on (its workflow capabilities' `testMode: true`),
     * kept as state.ui.workflowTestMode; a missing, older or failed answer is off. Never throws.
     */
    /**
     * Read the server's Workflow support. `fresh`: read it from the server again (after an admin change), where a
     * transport can; otherwise its start-time copy. A fresh read that fails keeps test mode as it is and closes Decision.
     */
    async readWorkflowTestMode({ fresh = false } = {}) {
        let on = false;
        let decision = normalizeWorkflowDecisionCapability(null);
        const refresh = fresh && typeof this.transport.refreshWorkflowCapabilities === "function";
        // Workflows are always on (owner 2026-11-08T08:03Z): the capabilities' `enabled` is not read.
        try {
            const capabilities = refresh
                ? await this.transport.refreshWorkflowCapabilities()
                : typeof this.transport.getWorkflowCapabilities === "function"
                    ? await this.transport.getWorkflowCapabilities() : null;
            on = capabilities?.testMode === true;
            decision = normalizeWorkflowDecisionCapability(capabilities?.workflows?.decision ?? capabilities?.decision);
        } catch {
            on = refresh ? this.getState().ui?.workflowTestMode === true : false;
        }
        this.dispatch({ type: "ui/workflowTestMode", on });
        this.dispatch({ type: "ui/workflowDecision", decision });
    }

    async start({ initialSessionId = null } = {}) {
        this._stopped = false;
        await this.transport.start();
        const authContext = typeof this.transport.getAuthContext === "function"
            ? this.transport.getAuthContext()
            : null;
        this.dispatch({
            type: "auth/context",
            principal: authContext?.principal ?? null,
            authorization: authContext?.authorization ?? null,
        });
        if (!this.getState().sessions.ownerFilterExplicit) {
            this.dispatch({
                type: "sessions/ownerFilter",
                filter: defaultOwnerFilterForPrincipal(authContext?.principal ?? null),
            });
        }
        const logConfig = typeof this.transport.getLogConfig === "function"
            ? this.transport.getLogConfig()
            : null;
        if (logConfig) {
            this.dispatch({
                type: "logs/config",
                available: logConfig.available,
                availabilityReason: logConfig.availabilityReason,
            });
        }
        await this.readWorkflowTestMode();
        let userSessions = null;
        try {
            userSessions = typeof this.transport.getUserSessionCapabilities === "function"
                ? await this.transport.getUserSessionCapabilities() : null;
        } catch {}
        this.dispatch({ type: "ui/canvasScriptIdentities", ids: userSessions?.canvasScriptIdentities });
        this.dispatch({
            type: "connection/ready",
            workersOnline: typeof this.transport.getWorkerCount === "function" ? this.transport.getWorkerCount() : null,
            statusText: "Connected",
        });
        // Latch the deep-link intent AFTER the default owner-filter dispatch
        // (a filter change releases the latch) and BEFORE the first refresh,
        // so the first catalog load resolves selection onto the link target.
        const deepLinkSessionId = String(initialSessionId || "").trim();
        if (deepLinkSessionId) {
            this.dispatch({ type: "sessions/navigationIntent", sessionId: deepLinkSessionId });
        }
        await this.refreshSessions();
        // Agent display titles decide how a named agent session's title reads
        // in the list; fetched once, off the start path.
        void this.loadAgentTitles().catch(() => {});
        // Bound sessions read their identity labels from the last identity list; fetched once, off the start path.
        void this.refreshBindableIdentities().catch(() => {});
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            this._visibilityChangeHandler = () => {
                if (document.visibilityState !== "visible") return;
                void this.refreshIdentityTokenRequests();
                if (this.catalogPollInFlight || this._catalogBackfillPromise) return;
                this.catalogPollInFlight = true;
                const mode = this.getState().sessions.listingSeen ? "delta" : "full";
                this.refreshSessions({ mode }).catch(() => {}).finally(() => {
                    this.catalogPollInFlight = false;
                });
            };
            document.addEventListener("visibilitychange", this._visibilityChangeHandler);
        }
        this.catalogTimer = setInterval(() => {
            this.pollCatalogTick().catch((error) => {
                this.dispatch({
                    type: "connection/error",
                    error: error?.message || String(error),
                    statusText: SESSION_REFRESH_FAILED_STATUS,
                });
            });
        }, 4000);
        this.startIdentityApprovalPolling();
        void this.refreshIdentityTokenRequests();
    }

    /** Poll the owner's pending approval requests, whatever page is open and whatever the catalog read is doing. */
    startIdentityApprovalPolling() {
        if (this.identityApprovalTimer) return;
        this.identityApprovalTimer = setInterval(() => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            void this.refreshIdentityTokenRequests();
        }, IDENTITY_APPROVAL_POLL_MS);
    }

    stopIdentityApprovalPolling() {
        if (this.identityApprovalTimer) clearInterval(this.identityApprovalTimer);
        this.identityApprovalTimer = null;
    }

    async stop() {
        this._stopped = true;
        this._featureRefreshSerial = (this._featureRefreshSerial || 0) + 1;
        this._featureUserSerial = (this._featureUserSerial || 0) + 1;
        this._catalogBackfillSeq = (this._catalogBackfillSeq || 0) + 1;
        this._catalogBackfillPromise = null;
        this._backfillGoneIds = null;
        for (const timer of this._liveTurnIdleTimers?.values() || []) clearTimeout(timer);
        this._liveTurnIdleTimers?.clear();
        for (const timer of this._outboxRecheckTimers || []) clearTimeout(timer);
        this._outboxRecheckTimers?.clear();
        if (this.catalogTimer) clearInterval(this.catalogTimer);
        this.catalogTimer = null;
        this.stopIdentityApprovalPolling();
        if (this._visibilityChangeHandler && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", this._visibilityChangeHandler);
        }
        this._visibilityChangeHandler = null;
        this._lastDetailSyncedAt?.clear();
        if (this.activeSessionDetailTimer) clearTimeout(this.activeSessionDetailTimer);
        this.activeSessionDetailTimer = null;
        this.activeSessionDetailSessionId = null;
        if (this.sessionRefreshTimer) clearTimeout(this.sessionRefreshTimer);
        this.sessionRefreshTimer = null;
        this.sessionHistoryExpansionLoads.clear();
        this.sessionOrchestrationStatsLoads.clear();
        this.detachActiveSession();
        this.detachLogStream();
        for (const entry of this._canvasArtifactSubscriptions?.values() || []) {
            entry.listeners.clear();
            try { entry.unsubscribe?.(); } catch { /* already gone */ }
        }
        this._canvasArtifactSubscriptions?.clear();
        supersedePreviewReads(this._previewReads);
        this._staleArtifactEntries?.clear();
        await this.transport.stop();
    }

    detachActiveSession() {
        // Timers belong to the subscription, not to a future visit to this session.
        const sessionId = this.activeSessionSubscriptionId;
        if (sessionId) {
            this._pendingLiveEventsBySession?.delete(sessionId);
            clearTimeout(this._liveTurnIdleTimers?.get(sessionId));
            this._liveTurnIdleTimers?.delete(sessionId);
            const history = this.getState().history.bySessionId.get(sessionId);
            if (history) this.dispatch({ type: "history/set", sessionId, history: {
                ...history, chat: history.chat.filter((item) => !item.liveTurn),
            } });
        }
        if (this.activeSessionUnsub) {
            this.activeSessionUnsub();
            this.activeSessionUnsub = null;
        }
        this.activeSessionSubscriptionId = null;
    }

    /**
     * A session no longer exists server-side (deleted locally or by another
     * client; the server answered 404). Unbind everything referencing it so
     * the detail/events/orchestration-stats loops stop instead of 404-spamming
     * on every refresh tick until reload.
     */
    handleSessionGone(sessionId) {
        if (!sessionId) return;
        // A folder row can never be "gone" from the session catalog: it is not
        // a session. Only sessions/groupsLoaded may remove one. Nor can a Terminated row (R4).
        if (isVirtualSessionRowId(sessionId)) return;
        supersedePreviewReads(this._previewReads, sessionId);
        this._staleArtifactEntries?.delete(sessionId);
        // An older in-flight catalog read must not undo an access revocation.
        this.sessionRefreshSeq = (this.sessionRefreshSeq || 0) + 1;
        if (this._backfillGoneIds) this._backfillGoneIds.add(sessionId);
        if (this.activeSessionSubscriptionId === sessionId) {
            this.detachActiveSession();
        }
        if (this.activeSessionDetailSessionId === sessionId && this.activeSessionDetailTimer) {
            clearTimeout(this.activeSessionDetailTimer);
            this.activeSessionDetailTimer = null;
            this.activeSessionDetailSessionId = null;
        }
        this._knownPromptArtifactNames?.delete(sessionId);
        this._reservedPromptArtifactNames?.delete(sessionId);
        this._lastDetailSyncedAt?.delete(sessionId);
        this._unreadEvents.delete(sessionId);
        // Also prompts of an earlier page that this one never showed.
        const owner = this._sentPromptOwner();
        for (const item of this.sentPrompts?.list(owner, sessionId) || []) this.sentPrompts.remove(owner, sessionId, item.id);
        this.dispatch({ type: "sessions/gone", sessionId });
    }

    detachLogStream() {
        if (this.logUnsubscribe) {
            this.logUnsubscribe();
            this.logUnsubscribe = null;
        }
    }

    recordCatalogHighWater(sessions) {
        let highWater = Number(this.catalogHighWaterMs) || 0;
        for (const session of sessions || []) {
            const ts = sessionUpdatedAtMs(session);
            if (ts > highWater) highWater = ts;
        }
        this.catalogHighWaterMs = highWater;
    }

    isLiveSessionStreamOpen() {
        if (typeof this.transport?.isSessionStreamConnected === "function") {
            return Boolean(this.transport.isSessionStreamConnected());
        }
        const api = this.transport?.api;
        if (api && typeof api === "object") {
            const openState = api.WebSocketImpl?.OPEN ?? 1;
            return Boolean(api.socket && api.socket.readyState === openState);
        }
        return true;
    }

    /**
     * The active stream is open but delivered nothing lately, and the session
     * changed since its events were last read. One read per change: a quiet
     * session costs nothing.
     */
    readsBehindSilentStream(sessionId) {
        return Date.now() - this._liveStreamHeardAt >= LIVE_STREAM_SILENT_MS
            && sessionUpdatedAtMs(this.getState().sessions.byId[sessionId]) !== this._silentStreamReadAt;
    }

    shouldSyncSessionDetail(sessionId) {
        if (!sessionId || isVirtualSessionRowId(sessionId)) return false;
        const session = this.getState().sessions.byId[sessionId];
        if (!session || session.isGroup) return false;
        const status = String(session.status || "").toLowerCase();
        if (ACTIVE_DETAIL_SYNC_STATUSES.has(status)) return true;
        // A restart changes the sandbox and not the session, so nothing else brings its state to the open details.
        if (["stopping", "starting"].includes(session.toolsSandbox?.computeState) || this.getState().admin?.sandboxes?.restarts?.[sessionId]?.pending) return true;
        if (!this._lastDetailSyncedAt || !this._lastDetailSyncedAt.has(sessionId)) return true;
        return this._lastDetailSyncedAt.get(sessionId) !== sessionUpdatedAtMs(session);
    }

    async pollCatalogTick() {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        // Do not queue more catalog traffic behind a slow periodic read or an
        // in-flight cold-boot background backfill.
        if (this.catalogPollInFlight || this._catalogBackfillPromise) return;
        this.catalogPollInFlight = true;
        try {
            this.catalogPollTickCount = (this.catalogPollTickCount || 0) + 1;
            const mode = this.catalogPollTickCount % 6 === 0 ? "full" : "delta";
            await this.refreshSessions({ mode });
        } finally {
            this.catalogPollInFlight = false;
        }
    }

    async refreshSessions({ mode = "auto" } = {}) {
        // FIRST, above every early return below (a selected group or a
        // navigation-intent branch returns before the tail): the worker
        // registry must refresh on every tick of the loop that provably runs.
        this.refreshWorkerRegistryIfStale().catch(() => {});
        this.refreshFeatureFlagsIfStale().catch(() => {});
        // The viewer's steering decision is not per session: read it on this
        // loop (throttled), so a session restored at startup gets it too.
        void this.refreshSteeringFeature();
        void this.refreshMotd();
        // Refreshes OVERLAP. The catalog loop ticks every 4s and a dozen
        // actions call this directly, while one run awaits several sequential
        // round-trips (N catalog pages, the folder list, up to two getSession
        // fetches) — easily longer than the tick. Without an ordering guard a
        // slow run applies a snapshot taken BEFORE a folder existed (or before
        // a member moved) on top of a newer one, and since groupsLoaded is
        // authoritative — "folders it omits are gone" — the folder is deleted,
        // its members reflow to the top level, and the next tick puts it back.
        // That is the flicker. Stamp each run and let only the newest apply.
        const refreshSeq = (this.sessionRefreshSeq = (this.sessionRefreshSeq || 0) + 1);
        if (mode === "full") {
            // An explicit full refresh supersedes any in-flight cold-boot backfill.
            this._catalogBackfillSeq = (this._catalogBackfillSeq || 0) + 1;
            this._catalogBackfillPromise = null;
            this._backfillGoneIds = null;
        }
        const preRefreshState = this.getState();
        const recoveringConnection = !preRefreshState.connection.connected || Boolean(preRefreshState.connection.error);
        const shouldClearRefreshFailureBanner = preRefreshState.ui.statusText === SESSION_REFRESH_FAILED_STATUS;
        const previousActive = this.getState().sessions.activeSessionId;
        const previousNavigationGeneration = this.navigationGeneration;
        const pendingIntent = preRefreshState.sessions.navigationIntent;

        // Incremental delta path: steady-state ticks 1..5 of every 6 ticks fetch
        // only rows updated since catalogHighWaterMs (with a 15s safety overlap)
        // plus soft-deleted tombstones (includeDeleted: true). Tick 6 runs a full
        // catalog reconciliation to prune revoked shares or side-table changes.
        const canDeltaSync = mode === "delta"
            && preRefreshState.sessions.listingSeen === true
            && Number(this.catalogHighWaterMs) > 0
            && typeof this.transport.listSessionsPage === "function"
            && pendingIntent?.status !== "pending";

        if (canDeltaSync) {
            const updatedAfter = Math.max(1, Number(this.catalogHighWaterMs) - 15_000);
            const deltaGroupRowsPromise = typeof this.transport.listSessionGroups === "function"
                ? Promise.resolve().then(() => this.transport.listSessionGroups())
                    .then(groups => (Array.isArray(groups) ? groups : []).map(sessionGroupToRow).filter(Boolean))
                    .catch(error => {
                        console.warn(`[PilotSwarmUi] session-group fetch failed, keeping the known folders: ${error?.message || error}`);
                        return null;
                    })
                : Promise.resolve(null);
            const [deltaRaw, pendingGroupRows] = await Promise.all([
                loadSessionCatalog(this.transport, {
                    includeDeleted: true,
                    updatedAfter,
                }),
                deltaGroupRowsPromise,
            ]);
            const deltaSessions = deltaRaw.map(normalizeSessionListRow);
            if (refreshSeq !== this.sessionRefreshSeq) return;
            this.recordCatalogHighWater(deltaSessions);
            const deletedActive = previousActive
                ? deltaSessions.find((row) => row?.sessionId === previousActive && (row.deletedAt != null || row.deleted === true))
                : null;
            this.batch(() => {
                if (recoveringConnection) {
                    this.dispatch({
                        type: "connection/ready",
                        workersOnline: typeof this.transport.getWorkerCount === "function" ? this.transport.getWorkerCount() : null,
                        ...(shouldClearRefreshFailureBanner ? { statusText: "Connected" } : {}),
                    });
                }
                const canvasSeed = [];
                for (const row of deltaSessions) {
                    if (row?.deletedAt != null || row?.deleted === true) continue;
                    for (const c of Array.isArray(row?.canvases) ? row.canvases : []) {
                        canvasSeed.push({ sessionId: row.sessionId, slot: c.slot, name: c.name, latestRev: c.latestRev, sizeBytes: c.sizeBytes });
                    }
                }
                if (canvasSeed.length) this.dispatch({ type: "canvas/seed", entries: canvasSeed });
                if (deltaSessions.length > 0) {
                    this.dispatch({ type: "sessions/deltaLoaded", sessions: deltaSessions });
                }
                if (pendingGroupRows) {
                    const nextSessions = Object.values(this.getState().sessions.byId);
                    this.dispatch({ type: "sessions/groupsLoaded", groups: pendingGroupRows, sessions: nextSessions });
                }
            });
            if (deletedActive) {
                this.handleSessionGone(previousActive);
            }
            if (deltaSessions.length > 0) {
                this.refreshBudgetPausesIfStale(deltaSessions).catch(() => {});
                this.refreshOpenSessionOwnerFilterModal();
            }
            await this._finalizePostCatalogRefresh({
                previousActive,
                previousNavigationGeneration,
                isSteadyPoll: true,
                forceActiveDetailSync: false,
            });
            return;
        }

        // The folder catalog is independent of the session pages: overlap its RTT.
        const groupRowsPromise = typeof this.transport.listSessionGroups === "function"
            ? Promise.resolve().then(() => this.transport.listSessionGroups())
                .then(groups => (Array.isArray(groups) ? groups : []).map(sessionGroupToRow).filter(Boolean))
                .catch(error => {
                    console.warn(`[PilotSwarmUi] session-group fetch failed, keeping the known folders: ${error?.message || error}`);
                    return null;
                })
            : Promise.resolve(null);

        // Cold-boot fast page-1 path: on initial load with a paged transport,
        // render page 1 + any deep-link target immediately while draining pages
        // 2..N in the background without flipping listingSeen prematurely.
        const canFastColdBoot = !preRefreshState.sessions.listingSeen
            && mode !== "full"
            && typeof this.transport.listSessionsPage === "function";

        let sessions = null;
        let pendingGroupRows = null;

        if (canFastColdBoot) {
            const page1 = await loadSessionCatalogPageOne(this.transport);
            const canSeedPageOne = (page1.hasMoreOnly || page1.hasMoreExclude)
                && page1.sessions.length > 0
                && (!page1.hasMoreOnly || page1.onlySessions.length > 0)
                && (!page1.hasMoreExclude || page1.excludeSessions.length > 0);
            if (canSeedPageOne) {
                let seedSessions = page1.sessions.map(normalizeSessionListRow);
                pendingGroupRows = await groupRowsPromise;
                seedSessions = await this._resolveCatalogIntentAndActive(seedSessions, pendingIntent, pendingGroupRows, preRefreshState, previousActive);
                if (refreshSeq !== this.sessionRefreshSeq) return;
                this.batch(() => {
                    if (recoveringConnection) {
                        this.dispatch({
                            type: "connection/ready",
                            workersOnline: typeof this.transport.getWorkerCount === "function" ? this.transport.getWorkerCount() : null,
                            ...(shouldClearRefreshFailureBanner ? { statusText: "Connected" } : {}),
                        });
                    }
                    if (pendingGroupRows) {
                        this.dispatch({ type: "sessions/groupsLoaded", groups: pendingGroupRows, sessions: seedSessions });
                    }
                    const canvasSeed = [];
                    for (const row of seedSessions) {
                        for (const c of Array.isArray(row?.canvases) ? row.canvases : []) {
                            canvasSeed.push({ sessionId: row.sessionId, slot: c.slot, name: c.name, latestRev: c.latestRev, sizeBytes: c.sizeBytes });
                        }
                    }
                    if (canvasSeed.length) this.dispatch({ type: "canvas/seed", entries: canvasSeed });
                    this.dispatch({ type: "sessions/initialPageSeed", sessions: seedSessions });
                });

                // Start a single background backfill with its own sequence so
                // concurrent auto-refreshes (e.g. user actions) cannot cancel
                // or restart the drain. Only mode === "full" or stop() cancels it.
                if (!this._catalogBackfillPromise) {
                    const backfillSeq = (this._catalogBackfillSeq = (this._catalogBackfillSeq || 0) + 1);
                    const backfillGoneIds = new Set();
                    this._backfillGoneIds = backfillGoneIds;
                    const seedExtraRows = seedSessions.filter((row) => !page1.sessions.some((p) => p?.sessionId === row?.sessionId));
                    const backfillPromise = (async () => {
                        const [moreOnly, moreExclude] = await Promise.all([
                            page1.hasMoreOnly
                                ? loadSessionCatalogPages(this.transport, "only", { startCursor: page1.nextCursorOnly })
                                : Promise.resolve([]),
                            page1.hasMoreExclude
                                ? loadSessionCatalogPages(this.transport, "exclude", { startCursor: page1.nextCursorExclude })
                                : Promise.resolve([]),
                        ]);
                        if (backfillSeq !== this._catalogBackfillSeq) return;
                        const currentById = this.getState().sessions.byId || {};
                        const catalogPageRows = [
                            ...page1.onlySessions,
                            ...moreOnly,
                            ...page1.excludeSessions,
                            ...moreExclude,
                        ];
                        const fetched = dedupeCatalogRows([
                            ...catalogPageRows,
                            ...seedExtraRows,
                        ]).map(normalizeSessionListRow);
                        const fetchedIds = new Set(fetched.map((row) => row?.sessionId).filter(Boolean));
                        // Preserve any sessions created or fetched into the store while
                        // the background backfill was draining, while respecting deletions.
                        const concurrentlyAdded = [];
                        for (const row of Object.values(currentById)) {
                            if (!row?.sessionId || row.isGroup || isVirtualSessionRowId(row.sessionId)) continue;
                            if (backfillGoneIds.has(row.sessionId) || fetchedIds.has(row.sessionId)) continue;
                            concurrentlyAdded.push(row);
                        }
                        const mergedFetched = [];
                        for (const row of fetched) {
                            if (!row?.sessionId || backfillGoneIds.has(row.sessionId)) continue;
                            const current = currentById[row.sessionId];
                            if (current && !current.isGroup && !isVirtualSessionRowId(current.sessionId)
                                && sessionUpdatedAtMs(current) > sessionUpdatedAtMs(row)) {
                                const merged = { ...row };
                                for (const [key, value] of Object.entries(current)) {
                                    if (value !== undefined) merged[key] = value;
                                }
                                mergedFetched.push(merged);
                            } else {
                                mergedFetched.push(row);
                            }
                        }
                        const fullSessions = [
                            ...mergedFetched,
                            ...concurrentlyAdded,
                        ];
                        this.recordCatalogHighWater(catalogPageRows);
                        this.batch(() => {
                            const canvasSeed = [];
                            for (const row of fullSessions) {
                                for (const c of Array.isArray(row?.canvases) ? row.canvases : []) {
                                    canvasSeed.push({ sessionId: row.sessionId, slot: c.slot, name: c.name, latestRev: c.latestRev, sizeBytes: c.sizeBytes });
                                }
                            }
                            if (canvasSeed.length) this.dispatch({ type: "canvas/seed", entries: canvasSeed });
                            this.dispatch({ type: "sessions/loaded", sessions: fullSessions });
                        });
                        this.refreshBudgetPausesIfStale(fullSessions).catch(() => {});
                        this.refreshOpenSessionOwnerFilterModal();
                    })()
                        .catch((error) => {
                            console.warn(`[PilotSwarmUi] background catalog backfill failed: ${error?.message || error}`);
                        })
                        .finally(() => {
                            if (this._catalogBackfillPromise === backfillPromise) {
                                this._catalogBackfillPromise = null;
                                this._backfillGoneIds = null;
                            }
                        });
                    this._catalogBackfillPromise = backfillPromise;
                }

                await this._finalizePostCatalogRefresh({
                    previousActive,
                    previousNavigationGeneration,
                    isSteadyPoll: false,
                    forceActiveDetailSync: false,
                });
                return;
            }
            if (page1.hasMoreOnly || page1.hasMoreExclude) {
                const [moreOnly, moreExclude] = await Promise.all([
                    page1.hasMoreOnly
                        ? loadSessionCatalogPages(this.transport, "only", { startCursor: page1.nextCursorOnly })
                        : Promise.resolve([]),
                    page1.hasMoreExclude
                        ? loadSessionCatalogPages(this.transport, "exclude", { startCursor: page1.nextCursorExclude })
                        : Promise.resolve([]),
                ]);
                sessions = dedupeCatalogRows([
                    ...page1.onlySessions,
                    ...moreOnly,
                    ...page1.excludeSessions,
                    ...moreExclude,
                ]).map(normalizeSessionListRow);
            } else {
                sessions = page1.sessions.map(normalizeSessionListRow);
            }
        } else {
            sessions = (await loadSessionCatalog(this.transport)).map(normalizeSessionListRow);
        }

        pendingGroupRows = await groupRowsPromise;
        sessions = await this._resolveCatalogIntentAndActive(sessions, pendingIntent, pendingGroupRows, preRefreshState, previousActive);
        // Everything above is READ-ONLY on the store (bar the navigation-intent
        // failures, which are keyed to a specific session and stay true). From
        // here down the run WRITES, so a run that a newer one has overtaken
        // must stop: its snapshot is older than what the store already holds.
        if (refreshSeq !== this.sessionRefreshSeq) return;
        this.recordCatalogHighWater(sessions);
        this.batch(() => {
            if (recoveringConnection) {
                this.dispatch({
                    type: "connection/ready",
                    workersOnline: typeof this.transport.getWorkerCount === "function" ? this.transport.getWorkerCount() : null,
                    ...(shouldClearRefreshFailureBanner ? { statusText: "Connected" } : {}),
                });
            }
            if (pendingGroupRows) {
                this.dispatch({ type: "sessions/groupsLoaded", groups: pendingGroupRows, sessions });
            }
            // Canvas summaries ride the list rows (session_canvases join) — seed
            // the store so rows mark on cold load, before any session is selected
            // or any live event arrives. Never regresses what live events already
            // know; see the canvas/seed reducer.
            const canvasSeed = [];
            for (const row of sessions) {
                for (const c of Array.isArray(row?.canvases) ? row.canvases : []) {
                    canvasSeed.push({ sessionId: row.sessionId, slot: c.slot, name: c.name, latestRev: c.latestRev, sizeBytes: c.sizeBytes });
                }
            }
            if (canvasSeed.length) this.dispatch({ type: "canvas/seed", entries: canvasSeed });
            this.dispatch({ type: "sessions/loaded", sessions });
        });
        // A row that says only "waiting" says nothing anyone can act on. Which
        // limit, whose allowance, which hold, which missing name — that lives
        // in the provider reads, so take them while the list holds a wait.
        this.refreshBudgetPausesIfStale(sessions).catch(() => {});
        this.refreshOpenSessionOwnerFilterModal();
        await this._finalizePostCatalogRefresh({
            previousActive,
            previousNavigationGeneration,
            isSteadyPoll: mode === "full",
            forceActiveDetailSync: mode === "full",
        });
    }

    async _resolveCatalogIntentAndActive(sessions, pendingIntent, pendingGroupRows, preRefreshState, previousActive) {
        let resolved = sessions;
        if (pendingIntent?.status === "pending" && isSessionGroupRowId(pendingIntent.sessionId)) {
            const folderRows = pendingGroupRows || preRefreshState.sessions.groupRows || [];
            if (!folderRows.some((row) => row?.sessionId === pendingIntent.sessionId)) {
                const folderFetchFailed = !pendingGroupRows && typeof this.transport.listSessionGroups === "function";
                this.dispatch({
                    type: "sessions/navigationIntentFailed",
                    sessionId: pendingIntent.sessionId,
                    errorKind: folderFetchFailed ? "network" : "not_found",
                });
            }
        } else if (
            pendingIntent?.status === "pending"
            && !resolved.some((session) => session?.sessionId === pendingIntent.sessionId)
            && typeof this.transport.getSession === "function"
        ) {
            try {
                const intentSession = await this.transport.getSession(pendingIntent.sessionId);
                if (intentSession?.sessionId) {
                    resolved = [...resolved, normalizeSessionListRow(intentSession)];
                } else {
                    this.dispatch({
                        type: "sessions/navigationIntentFailed",
                        sessionId: pendingIntent.sessionId,
                        errorKind: "not_found",
                    });
                }
            } catch (error) {
                this.dispatch({
                    type: "sessions/navigationIntentFailed",
                    sessionId: pendingIntent.sessionId,
                    errorKind: classifyNavigationLoadError(error),
                });
            }
        }
        const active = previousActive;
        if (
            active
            && !isVirtualSessionRowId(active)
            && !resolved.some((session) => session?.sessionId === active)
            && typeof this.transport.getSession === "function"
        ) {
            const activeSession = await this.transport.getSession(active).catch(() => null);
            if (activeSession?.sessionId) {
                resolved = [...resolved, normalizeSessionListRow(activeSession)];
            }
        }
        return resolved;
    }

    async _finalizePostCatalogRefresh({ previousActive, previousNavigationGeneration, isSteadyPoll = false, forceActiveDetailSync = false }) {
        const selected = this.getState().sessions.activeSessionId;
        const syncedIds = new Set();
        if (selected) {
            if (selected !== previousActive) {
                if (!isVirtualSessionRowId(selected)) {
                    const selectedIntent = this.getState().sessions.navigationIntent;
                    if (selectedIntent && selectedIntent.sessionId === selected && selectedIntent.status !== "failed") {
                        try {
                            await this.loadSession(selected, { keepWorkflowRow: true });
                        } catch (error) {
                            this.dispatch({
                                type: "sessions/navigationIntentFailed",
                                sessionId: selected,
                                errorKind: classifyNavigationLoadError(error),
                            });
                        }
                    } else {
                        await this.loadSession(selected, { keepWorkflowRow: true });
                    }
                }
                return;
            }
            if (isVirtualSessionRowId(selected)) {
                return;
            }
            const existingHistory = this.getState().history.bySessionId.get(selected);
            if (!Array.isArray(existingHistory?.events)) {
                await this.ensureSessionHistory(selected, { force: true }).catch(() => {});
            }
            if (this.getState().sessions.activeSessionId !== selected
                || this.navigationGeneration !== previousNavigationGeneration) return;
            // Boot-restore can hydrate the selection through THIS branch
            // instead of loadSession (whether the profile poll beats the first
            // sessions refresh is a race), so the canvas snapshot must be
            // armed here too. Memoized — refreshes after the first are free.
            this.ensureCanvasSnapshot(selected).catch(() => {});
            const hasLiveSub = this.activeSessionSubscriptionId === selected && Boolean(this.activeSessionUnsub);
            if (!hasLiveSub) {
                this.attachActiveSession(selected);
            }
            if (!isSteadyPoll || forceActiveDetailSync || this.shouldSyncSessionDetail(selected)) {
                await this.syncSessionDetail(selected).catch(() => {});
            }
            if (!hasLiveSub || !this.isLiveSessionStreamOpen() || this._unreadEvents.get(selected)?.failed) {
                await this.syncSessionEvents(selected).catch(() => {});
            } else if (this.readsBehindSilentStream(selected)) {
                const changedAt = sessionUpdatedAtMs(this.getState().sessions.byId[selected]);
                await this.syncSessionEvents(selected, { maxPages: CATCH_UP_SYNC_PAGES })
                    .then(() => { this._silentStreamReadAt = changedAt; }, () => {});
            }
            // Review UI2-F1: the Workflow button's dot reads the Workflows' models; read changed ones whether or not shown.
            this.refreshWorkflowAttention();
            syncedIds.add(selected);
            const state = this.getState();
            const activeSession = state.sessions.byId[selected] || null;
            if (activeSession?.parentSessionId && typeof this.transport.getSession === "function") {
                const siblingIds = Object.values(state.sessions.byId)
                    .filter((session) => session?.parentSessionId === activeSession.parentSessionId)
                    .map((session) => session.sessionId)
                    .filter((sessionId) => sessionId && sessionId !== selected && (!isSteadyPoll || this.shouldSyncSessionDetail(sessionId)))
                    .slice(0, 6);
                await Promise.all(siblingIds.map((sessionId) => this.syncSessionDetail(sessionId).catch(() => {})));
                for (const sessionId of siblingIds) syncedIds.add(sessionId);
            }
        }
        await this.syncVisibleSessionDetails(syncedIds, { onlyChangedOrActive: isSteadyPoll }).catch(() => {});
        this.ensureInspectorData().catch(() => {});
        this.evictStaleSessionState();
    }

    /**
     * Refresh the worker registry at most every 20s. Never throws.
     * Records EVERY attempt (including skips and why) so the Node Map can
     * distinguish "the refresh never ran" from "the fetch failed" — the two
     * used to look identical in the UI.
     */
    async refreshWorkerRegistryIfStale() {
        const workers = this.getState().admin?.workers;
        // The registry is fleet:admin. Polling it as a plain user is a 403
        // every few seconds and a red console for nothing.
        const role = this.getState().auth?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous" || this.getState().admin?.profile?.isAdmin === true;
        if (!isAdmin) {
            this.dispatch({ type: "admin/workers/attempt", skip: "not admin" });
            return;
        }
        if (workers?.loading) {
            this.dispatch({ type: "admin/workers/attempt", skip: "already in flight" });
            return;
        }
        if (workers?.fetchedAt && (Date.now() - workers.fetchedAt) < 20_000) {
            this.dispatch({ type: "admin/workers/attempt", skip: "fresh" });
            return;
        }
        this.dispatch({ type: "admin/workers/attempt", skip: null });
        await this.refreshAdminWorkers();
    }

    /**
     * Evict cached orchestration, executionHistory, and file-preview state for sessions
     * that are not the active session and haven't been fetched recently.
     * Keeps memory bounded when hundreds of sessions accumulate.
     */
    evictStaleSessionState() {
        const state = this.getState();
        const activeSessionId = state.sessions.activeSessionId;
        const now = Date.now();
        const STALE_MS = 60_000; // 1 minute
        const MAX_CACHED = 20;

        // Evict stale orchestration stats
        const orchEntries = Object.entries(state.orchestration.bySessionId || {});
        if (orchEntries.length > MAX_CACHED) {
            const toEvict = orchEntries
                .filter(([id, entry]) => id !== activeSessionId && !entry?.loading)
                .sort((a, b) => (a[1]?.fetchedAt || 0) - (b[1]?.fetchedAt || 0))
                .slice(0, orchEntries.length - MAX_CACHED)
                .filter(([, entry]) => (now - (entry?.fetchedAt || 0)) > STALE_MS);
            if (toEvict.length > 0) {
                this.dispatch({ type: "orchestration/evict", sessionIds: toEvict.map(([id]) => id) });
            }
        }

        // Evict stale executionHistory
        const execEntries = Object.entries(state.executionHistory?.bySessionId || {});
        if (execEntries.length > MAX_CACHED) {
            const toEvict = execEntries
                .filter(([id, entry]) => id !== activeSessionId && !entry?.loading)
                .sort((a, b) => (a[1]?.fetchedAt || 0) - (b[1]?.fetchedAt || 0))
                .slice(0, execEntries.length - MAX_CACHED)
                .filter(([, entry]) => (now - (entry?.fetchedAt || 0)) > STALE_MS);
            if (toEvict.length > 0) {
                this.dispatch({ type: "executionHistory/evict", sessionIds: toEvict.map(([id]) => id) });
            }
        }

        // Evict stale file previews (keep entries list, drop preview content)
        const fileEntries = Object.entries(state.files.bySessionId || {});
        if (fileEntries.length > MAX_CACHED) {
            const selectedArtifactId = state.files?.selectedArtifactId;
            const shownFileSessionId = selectSelectedFileBrowserItem(state)?.sessionId
                || (typeof selectedArtifactId === "string" && selectedArtifactId.includes("/")
                    ? selectedArtifactId.slice(0, selectedArtifactId.indexOf("/"))
                    : null);
            const toEvict = fileEntries
                .filter(([id]) => id !== activeSessionId && id !== shownFileSessionId)
                .slice(0, Math.max(0, fileEntries.length - MAX_CACHED));
            if (toEvict.length > 0) {
                this.dispatch({ type: "files/evictPreviews", sessionIds: toEvict.map(([id]) => id) });
            }
        }

        // Evict stale history for non-visible sessions when count is very high
        const historyEntries = [...state.history.bySessionId.entries()];
        if (historyEntries.length > MAX_CACHED * 2) {
            const toEvict = historyEntries
                .filter(([id]) => id !== activeSessionId)
                .slice(0, historyEntries.length - MAX_CACHED * 2)
                .map(([id]) => id);
            if (toEvict.length > 0) {
                this.dispatch({ type: "history/evict", sessionIds: toEvict });
            }
        }
    }

    async syncVisibleSessionDetails(excludedIds = new Set(), { onlyChangedOrActive = false } = {}) {
        if (typeof this.transport.getSession !== "function") return;

        const state = this.getState();
        const layout = computeLegacyLayout(
            {
                width: state.ui.layout.viewportWidth,
                height: state.ui.layout.viewportHeight,
            },
            state.ui.layout.paneAdjust,
            state.ui.promptRows ?? getPromptInputRows(state.ui.prompt),
            state.ui.layout.sessionPaneAdjust,
            state.ui.layout.activityPaneAdjust,
            state.ui.fullscreenPane,
        );
        const maxRows = this.getSessionListMaxRows(layout);
        const visibleRows = selectVisibleSessionRows(state, maxRows);
        const sessionIds = [...new Set(
            visibleRows
                .map((row) => row.sessionId)
                // Folder and Terminated rows are visible rows but not sessions (R4).
                .filter((sessionId) => sessionId
                    && !isVirtualSessionRowId(sessionId)
                    && !excludedIds.has(sessionId)
                    && (!onlyChangedOrActive || this.shouldSyncSessionDetail(sessionId))),
        )];
        if (sessionIds.length === 0) return;

        await Promise.all(sessionIds.map((sessionId) => this.syncSessionDetail(sessionId).catch(() => {})));
    }

    /**
     * Append the events recorded after `afterSeq` to an in-memory history.
     * Returns the merged history, the unchanged history when there is
     * nothing new, or null when the delta is clamped (caller reloads).
     */
    async catchUpSessionHistory(sessionId, existingHistory, afterSeq) {
        const CATCH_UP_PAGE_LIMIT = 1000;
        let newEvents;
        try {
            newEvents = await this.transport.getSessionEvents(sessionId, afterSeq, CATCH_UP_PAGE_LIMIT);
        } catch (error) {
            if (isSessionGoneError(error)) {
                this.handleSessionGone(sessionId);
            }
            return null;
        }
        if (!Array.isArray(newEvents) || newEvents.length >= CATCH_UP_PAGE_LIMIT) {
            return null;
        }
        if (newEvents.length === 0) {
            return existingHistory;
        }
        let history = withOvertakenEvents(
            this.getState().history.bySessionId.get(sessionId) || existingHistory,
            newEvents,
            sessionId,
        );
        // Events a live update already added are re-reads: exact ids only.
        const appended = new Set();
        for (const event of newEvents) {
            if (event.seq <= (history.lastSeq || 0)) continue;
            history = appendEventToHistory(history, event);
            appended.add(event);
        }
        history = {
            ...history,
            // Appends must never shrink the expanded window's clamp budget.
            loadedEventLimit: Math.max(
                Number(existingHistory.loadedEventLimit) || 0,
                Array.isArray(history.events) ? history.events.length : 0,
            ),
        };
        this.batch(() => {
            this.dispatch({ type: "history/set", sessionId, history });
            for (const event of newEvents) {
                this.reconcileOutboxAgainstEvent(sessionId, event, { exact: !appended.has(event) });
            }
            const derivedModel = extractSessionModelFromEvents(newEvents);
            const currentSession = this.getState().sessions.byId[sessionId] || { sessionId };
            const derivedContextUsage = extractSessionContextUsageFromEvents(currentSession.contextUsage, newEvents);
            if (derivedModel || derivedContextUsage) {
                this.dispatch({
                    type: "sessions/merged",
                    session: {
                        sessionId,
                        ...(derivedModel || {}),
                        ...(derivedContextUsage ? { contextUsage: derivedContextUsage } : {}),
                    },
                });
            }
        });
        return history;
    }

    async ensureSessionHistory(sessionId, options = {}) {
        // Folder and Terminated rows are not sessions: they have no history (R4).
        if (!sessionId || isVirtualSessionRowId(sessionId)) return null;
        if (this.sessionHistoryLoads.has(sessionId)) return this.sessionHistoryLoads.get(sessionId);
        const existing = this.getState().history.bySessionId.get(sessionId);
        if (!options.force && existing?.events && existing?.loadState !== "failed") return existing;
        this.dispatch({ type: "history/loadState", sessionId, loadState: "loading" });
        const pending = this.loadSessionHistory(sessionId, { ...options, force: true });
        this.sessionHistoryLoads.set(sessionId, pending);
        try {
            const result = await pending;
            this.dispatch({ type: "history/loadState", sessionId, loadState: "loaded" });
            return result;
        } catch (error) {
            this.dispatch({ type: "history/loadState", sessionId, loadState: "failed" });
            throw error;
        } finally {
            if (this.sessionHistoryLoads.get(sessionId) === pending) this.sessionHistoryLoads.delete(sessionId);
        }
    }

    async loadSessionHistory(sessionId, { force = false } = {}) {
        if (!sessionId) return null;
        const existingHistory = this.getState().history.bySessionId.get(sessionId);
        const requestedLimit = Math.min(
            HISTORY_REENTRY_MAX_EVENTS,
            Math.max(
                DEFAULT_HISTORY_EVENT_LIMIT,
                Number(existingHistory?.loadedEventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
            ),
        );
        if (!force && existingHistory?.events) {
            return existingHistory;
        }

        // Re-entry catch-up: when the expanded window is already in memory,
        // fetch only the delta after lastSeq and append — the user's pulled-in
        // older history (and its cursor) survives switching sessions. Fall
        // back to a full window reload when the delta hits the server's
        // 1000-row page clamp (too far behind to append reliably).
        const unread = this._unreadEvents.get(sessionId);
        const allRead = () => {
            if (unread && this._unreadEvents.get(sessionId) === unread) this._unreadEvents.delete(sessionId);
        };
        const catchUpFrom = unread?.after ?? (Number(existingHistory?.lastSeq) || 0);
        if (force && catchUpFrom > 0 && Array.isArray(existingHistory?.events) && existingHistory.events.length > 0) {
            const caughtUp = await this.catchUpSessionHistory(sessionId, existingHistory, catchUpFrom);
            if (caughtUp) {
                allRead();
                return caughtUp;
            }
        }

        const loadPromise = (async () => {
            let events;
            try {
                events = await this.transport.getSessionEvents(sessionId, undefined, requestedLimit);
            } catch (error) {
                if (isSessionGoneError(error)) {
                    this.handleSessionGone(sessionId);
                    return null;
                }
                throw error;
            }
            const current = this.getState().history.bySessionId.get(sessionId);
            // Durable events and previews can arrive while REST is pending.
            // Merge that newer truth before replacing the loaded window.
            const mergedEvents = [...new Map([...(events || []), ...(current?.events || [])]
                .map((event) => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq);
            let history = {
                ...buildHistoryModel(mergedEvents, { requestedLimit }),
                lastSeq: mergedEvents.at(-1)?.seq || 0,
            };
            history.closedLiveKeys = current?.closedLiveKeys || [];
            history.closedLiveStreams = current?.closedLiveStreams || [];
            const newTerminal = mergedEvents.some((event) => event.seq > (current?.lastSeq || 0)
                && ["session.turn_completed", "session.turn_stopped"].includes(event.eventType));
            for (const item of current?.chat || []) {
                if (item.streamSettling) {
                    history.chat = history.chat.map((message) => message.messageId === item.messageId
                        ? { ...item, ...message } : message);
                } else if (item.liveTurn && !newTerminal) {
                    // Reuse the item itself: its key, reveal clock and memoized
                    // rendering belong to this visit, not the REST response.
                    if (!history.chat.some((message) => message.messageId && message.messageId === item.messageId)) {
                        history.chat.push(item);
                    } else {
                        const finalEvent = mergedEvents.find((event) => event.eventType === "assistant.message" && event.data?.messageId === item.messageId);
                        if (finalEvent) {
                            const reconciled = appendEventToHistory({ chat: [item], events: [], activity: [], lastSeq: 0 }, finalEvent).chat[0];
                            history.chat = history.chat.map((message) => message.messageId === item.messageId ? { ...reconciled, ...message } : message);
                        }
                    }
                }
            }
            history = preserveNativeTaskProgress(history, current, sessionId);
            allRead();
            this.batch(() => {
                this.dispatch({
                    type: "history/set",
                    sessionId,
                    history,
                });
                // Bulk-loaded events bypass mergeSessionEvent, so reconcile the
                // outbox here too. Without this, an outbox item whose durable
                // user.message arrived before the page subscribed (e.g., because
                // ensureSessionHistory ran first on attach, or after a force
                // refresh) stays stuck as "queued" or "cancelling" forever.
                // Historical events: exact client message ids only.
                for (const event of events || []) {
                    this.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
                }
                const derivedModel = extractSessionModelFromEvents(events);
                const currentSession = this.getState().sessions.byId[sessionId] || { sessionId };
                const derivedContextUsage = extractSessionContextUsageFromEvents(currentSession.contextUsage, events);
                if (derivedModel || derivedContextUsage) {
                    this.dispatch({
                        type: "sessions/merged",
                        session: {
                            sessionId,
                            ...(derivedModel || {}),
                            ...(derivedContextUsage ? { contextUsage: derivedContextUsage } : {}),
                        },
                    });
                }
            });
            return history;
        })();
        return loadPromise;
    }

    async ensureInspectorData(targetTab = this.getState().ui.inspectorTab) {
        if (targetTab === IDENTITY_TOOL_CALLS_TAB) {
            await this.refreshIdentityToolCalls();
            return;
        }
        if (targetTab === "sequence") {
            const activeSessionId = this.getState().sessions.activeSessionId;
            if (!activeSessionId) return;
            await this.ensureSessionHistory(activeSessionId).catch(() => {});
            await this.ensureOrchestrationStats(activeSessionId).catch(() => {});
            return;
        }
        if (targetTab === "nodes") {
            // Registry-first: the node list leads with the worker registry
            // (specs, phases, health). Refresh it on the same cadence the
            // history loads ride, throttled to the ~20s heartbeat interval;
            // non-admin transports fail quietly and the view degrades to
            // history-derived nodes.
            // No silent skip here: refreshAdminWorkers itself reports every
            // outcome (missing method, error, empty) so the pane can never sit
            // on a pristine "not fetched yet" state with nothing explaining it.
            void this.refreshWorkerRegistryIfStale().catch(() => {});
            // Only fetch history for visible session rows — not the entire catalog.
            // With hundreds of sessions, fetching all of them every 4s causes unbounded memory growth.
            const state = this.getState();
            const layout = computeLegacyLayout(
                {
                    width: state.ui.layout.viewportWidth,
                    height: state.ui.layout.viewportHeight,
                },
                state.ui.layout.paneAdjust,
                state.ui.promptRows ?? getPromptInputRows(state.ui.prompt),
                state.ui.layout.sessionPaneAdjust,
                state.ui.layout.activityPaneAdjust,
                state.ui.fullscreenPane,
            );
            const maxRows = this.getSessionListMaxRows(layout);
            const visibleRows = selectVisibleSessionRows(state, maxRows);
            const sessionIds = [...new Set(
                visibleRows
                    .map((row) => row.sessionId)
                    // Folder and Terminated rows have no history (R4).
                    .filter((sessionId) => sessionId && !isVirtualSessionRowId(sessionId)),
            )];
            if (sessionIds.length === 0) return;
            await Promise.allSettled(sessionIds.map((sessionId) => this.ensureSessionHistory(sessionId)));
            return;
        }
        if (targetTab === "files") {
            await this.ensureFilesForScope(selectFilesScope(this.getState()));
        }
        if (targetTab === "history") {
            const activeSessionId = this.getState().sessions.activeSessionId;
            const current = activeSessionId
                ? this.getState().executionHistory?.bySessionId?.[activeSessionId] || null
                : null;
            if (activeSessionId && !current) {
                await this.ensureExecutionHistory(activeSessionId);
            }
        }
        if (targetTab === "stats") {
            await this.ensureSessionStats().catch(() => {});
            await this.ensureFleetStats().catch(() => {});
        }
    }

    async ensureOrchestrationStats(sessionId, { force = false } = {}) {
        if (!sessionId || typeof this.transport.getOrchestrationStats !== "function") return null;

        const current = this.getState().orchestration.bySessionId?.[sessionId] || null;
        const now = Date.now();
        if (!force && current?.loading) return current;
        if (
            !force
            && current
            && Number.isFinite(current.fetchedAt)
            && (now - current.fetchedAt) < ORCHESTRATION_STATS_REFRESH_MS
        ) {
            return current;
        }
        if (!force && this.sessionOrchestrationStatsLoads.has(sessionId)) {
            return this.sessionOrchestrationStatsLoads.get(sessionId);
        }

        this.dispatch({ type: "orchestration/statsLoading", sessionId });
        const loadPromise = (async () => {
            try {
                const stats = await this.transport.getOrchestrationStats(sessionId);
                this.dispatch({
                    type: "orchestration/statsLoaded",
                    sessionId,
                    stats,
                    fetchedAt: Date.now(),
                });
                return this.getState().orchestration.bySessionId?.[sessionId] || null;
            } catch (error) {
                if (isSessionGoneError(error)) {
                    this.handleSessionGone(sessionId);
                    return null;
                }
                this.dispatch({
                    type: "orchestration/statsError",
                    sessionId,
                    error: error?.message || String(error),
                    fetchedAt: Date.now(),
                });
                return null;
            }
        })().finally(() => {
            this.sessionOrchestrationStatsLoads.delete(sessionId);
        });
        this.sessionOrchestrationStatsLoads.set(sessionId, loadPromise);
        return loadPromise;
    }

    async ensureSessionStats({ force = false } = {}) {
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId || typeof this.transport.getSessionMetricSummary !== "function") return;

        const current = this.getState().sessionStats?.bySessionId?.[sessionId] || null;
        const now = Date.now();
        if (!force && current?.loading) return;
        if (!force && current && Number.isFinite(current.fetchedAt) && (now - current.fetchedAt) < SESSION_STATS_REFRESH_MS) return;

        this.dispatch({ type: "sessionStats/loading", sessionId });
        try {
            const [summary, tokensByModel, treeStats, skillUsage, treeSkillUsage, factsStats, treeFactsStats, workspace] = await Promise.all([
                this.transport.getSessionMetricSummary(sessionId),
                typeof this.transport.getSessionTokensByModel === "function"
                    ? this.transport.getSessionTokensByModel(sessionId).catch(() => [])
                    : [],
                typeof this.transport.getSessionTreeStats === "function"
                    ? this.transport.getSessionTreeStats(sessionId)
                    : null,
                typeof this.transport.getSessionSkillUsage === "function"
                    ? this.transport.getSessionSkillUsage(sessionId).catch(() => null)
                    : null,
                typeof this.transport.getSessionTreeSkillUsage === "function"
                    ? this.transport.getSessionTreeSkillUsage(sessionId).catch(() => null)
                    : null,
                typeof this.transport.getSessionFactsStats === "function"
                    ? this.transport.getSessionFactsStats(sessionId).catch(() => null)
                    : null,
                typeof this.transport.getSessionTreeFactsStats === "function"
                    ? this.transport.getSessionTreeFactsStats(sessionId).catch(() => null)
                    : null,
                typeof this.transport.getSessionWorkspace === "function"
                    ? this.transport.getSessionWorkspace(sessionId).catch(() => null)
                    : null,
            ]);
            this.dispatch({ type: "sessionStats/loaded", sessionId, summary, tokensByModel, treeStats, skillUsage, treeSkillUsage, factsStats, treeFactsStats, workspace });
        } catch {
            this.dispatch({ type: "sessionStats/loaded", sessionId, summary: null, tokensByModel: [], treeStats: null, skillUsage: null, treeSkillUsage: null, factsStats: null, treeFactsStats: null });
        }
    }

    async ensureFleetStats({ force = false } = {}) {
        if (typeof this.transport.getFleetStats !== "function") return;        const current = this.getState().fleetStats;
        const now = Date.now();
        if (!force && current?.loading) return;
        if (!force && current?.data && Number.isFinite(current.fetchedAt) && (now - current.fetchedAt) < FLEET_STATS_REFRESH_MS) return;

        this.dispatch({ type: "fleetStats/loading" });
        try {
            const since = new Date(Date.now() - FLEET_STATS_DEFAULT_WINDOW_DAYS * 86400_000);
            // Include soft-deleted sessions in the rolling window so the
            // aggregates reflect work that *happened* in the last 30 days,
            // not just sessions that still exist. Deleted-but-recent
            // sessions are still part of the operator's reality (cost,
            // tokens, skill usage) until the underlying rows are pruned.
            const fleetOpts = { since, includeDeleted: true };
            const [data, userStats, skillUsage, retrievalUsage, sharedFactsStats, factsTombstoneStats] = await Promise.all([
                this.transport.getFleetStats(fleetOpts),
                typeof this.transport.getUserStats === "function"
                    ? this.transport.getUserStats(fleetOpts).catch(() => null)
                    : null,
                typeof this.transport.getFleetSkillUsage === "function"
                    ? this.transport.getFleetSkillUsage(fleetOpts).catch(() => null)
                    : null,
                typeof this.transport.getFleetRetrievalUsage === "function"
                    ? this.transport.getFleetRetrievalUsage(fleetOpts).catch(() => null)
                    : null,
                typeof this.transport.getSharedFactsStats === "function"
                    ? this.transport.getSharedFactsStats().catch(() => null)
                    : null,
                typeof this.transport.getFactsTombstoneStats === "function"
                    ? this.transport.getFactsTombstoneStats().catch(() => null)
                    : null,
            ]);
            this.dispatch({ type: "fleetStats/loaded", data, userStats, skillUsage, retrievalUsage, sharedFactsStats, factsTombstoneStats });
        } catch {
            this.dispatch({ type: "fleetStats/loaded", data: null, userStats: null, skillUsage: null, retrievalUsage: null, sharedFactsStats: null, factsTombstoneStats: null });
        }
    }

    // ─── Admin Console ─────────────────────────────────────────

    /**
     * Open the Admin Console (replaces sessions+chat with the per-user
     * admin view) and refresh the user profile so the UI is current.
     */
    syncToolsSandboxCapabilities() {
        if (typeof this.transport.getToolsSandboxCapabilities !== "function") return null;
        const caps = this.transport.getToolsSandboxCapabilities();
        if (!caps || typeof caps !== "object") return null;
        const next = {
            hasManagedProviders: caps.hasManagedProviders === true,
            hasAdminContributions: caps.hasAdminContributions === true,
        };
        const prev = this.getState().admin?.sandboxes?.capabilities;
        if (!prev || prev.hasManagedProviders !== next.hasManagedProviders || prev.hasAdminContributions !== next.hasAdminContributions) {
            this._patchAdminSandboxes({ capabilities: next });
        }
        return next;
    }

    async openAdminConsole() {
        // One MODE at a time — see openBudget.
        if (this.getState().ui?.budgetOpen) this.closeBudget();
        const sandboxCaps = this.syncToolsSandboxCapabilities();
        this.dispatch({ type: "admin/visibility", visible: true });
        this.dispatch({ type: "admin/connectedSessions", patch: { available: this._connectedSessionsAvailable() } });
        await this.refreshAdminProfile().catch(() => {});
        // The identity list decides whether Connected sessions is offered; read it again, then decide again.
        await this.refreshBindableIdentities().catch(() => {});
        this.dispatch({ type: "admin/connectedSessions", patch: { available: this._connectedSessionsAvailable() } });
        if (this.getState().admin?.section === "features") void this.refreshFeatureFlags();
        if (this.getState().admin?.section === "motd") void this.refreshAdminMotds();
        // For a person, the settings tree shows "My sandboxes" by their flag and list. An administrator always has it.
        if (this.getState().admin?.section === "sandboxes"
            || (sandboxCaps?.hasManagedProviders && !this.getState().admin?.profile?.isAdmin)) {
            void this.refreshAdminToolsSandboxes().catch(() => {});
        }
        void this.refreshAdminModelProviders().catch(() => {});
        void this.refreshAdminAgentPackages().catch(() => {});
    }

    /** Close the Admin Console and return to the standard workspace. */
    closeAdminConsole() {
        this.dispatch({ type: "admin/visibility", visible: false });
    }

    /**
     * The Sessions view: the session list, chat and the panels (named
     * "workspace" in code from before session workspaces existed). Closes
     * whichever other view is up. A real destination, so the toolbar can offer
     * "back to the sessions view" as a button rather than "close whatever is
     * open".
     */
    openWorkspace() {
        if (this.getState().admin?.visible) this.closeAdminConsole();
        if (this.getState().ui?.budgetOpen) this.closeBudget();
    }

    /** Which mode is on screen: "workspace" | "budget" | "admin". */
    currentMode() {
        const state = this.getState();
        if (state.admin?.visible) return "admin";
        if (state.ui?.budgetOpen) return "budget";
        return "workspace";
    }

    /**
     * Land on a freshly created session. Selecting it is not enough: the
     * Admin Console REPLACES the workspace, so creating from there left the
     * new session selected behind a pane that does not show it — the create
     * appeared to do nothing but print a status line. Any workspace-replacing
     * surface has to be dismissed here, not just the focus moved.
     */
    revealCreatedSession() {
        if (this.getState().admin?.visible) this.closeAdminConsole();
        this.closeBudget();
        this.dispatch({ type: "ui/revealCreatedSession", sessionId: this.getState().sessions.activeSessionId });
        this.setFocus(FOCUS_REGIONS.PROMPT);
    }

    /**
     * Re-fetch the current user's profile (settings + ghcp key-set
     * flag). Safe to call repeatedly; updates state in place.
     */
    async refreshAdminProfile() {
        if (typeof this.transport.getCurrentUserProfile !== "function") {
            this.dispatch({ type: "admin/profile/loadFailed", error: "Admin Console is not available on this transport." });
            return null;
        }
        this.dispatch({ type: "admin/profile/loading" });
        try {
            const profile = await this.transport.getCurrentUserProfile();
            this.dispatch({ type: "admin/profile/loaded", profile });
            await this.refreshSystemGhcpKeyStatus(profile);
            return profile || null;
        } catch (error) {
            this.dispatch({ type: "admin/profile/loadFailed", error: error?.message || String(error) });
            return null;
        }
    }

    /**
     * Load the SYSTEM user's Copilot key status (admins only). Quietly a
     * no-op when the caller is not admin or the transport predates the
     * feature, so the Admin Console degrades to the per-user-only view.
     */
    async refreshSystemGhcpKeyStatus(profile = null) {
        const effective = profile || this.getState().admin?.profile || null;
        if (!effective?.isAdmin) return null;
        if (typeof this.transport.getSystemGitHubCopilotKeyStatus !== "function") return null;
        this.dispatch({ type: "admin/systemGhcpKey/loading" });
        try {
            const status = await this.transport.getSystemGitHubCopilotKeyStatus();
            this.dispatch({ type: "admin/systemGhcpKey/loaded", status });
            return status || null;
        } catch (error) {
            this.dispatch({ type: "admin/systemGhcpKey/loadFailed", error: error?.message || String(error) });
            return null;
        }
    }

    /**
     * Admin-only: switch the key editor between "your key" and
     * "System key" (the key ownerless system sessions run on).
     */
    setAdminGhcpKeyStoreAsSystem(value) {
        if (value && !this.getState().admin?.profile?.isAdmin) return;
        this.dispatch({ type: "admin/ghcpKey/setSystemTarget", value: Boolean(value) });
    }

    async refreshAdminModelProviders() {
        const required = ["listProviders", "getModelDefaults"];
        if (required.some((name) => typeof this.transport[name] !== "function")) {
            this.dispatch({ type: "admin/modelProviders/loadFailed", error: "Model provider management is not available on this transport." });
            return null;
        }
        this.dispatch({ type: "admin/modelProviders/loading" });
        try {
            const [providerResult, modelResult, defaults, decisionModels] = await Promise.all([
                this.transport.listProviders(),
                typeof this.transport.getModelsByProvider === "function"
                    ? this.transport.getModelsByProvider()
                    : this.transport.listModels(),
                // A defaults read that fails fails the load: the screen keeps its last defaults and shows the error, so a
                // cycle never starts from an empty value. The server reports a Decision default problem inside the answer.
                this.transport.getModelDefaults(),
                typeof this.transport.listRuntimeDecisionModels === "function"
                    ? Promise.resolve(this.transport.listRuntimeDecisionModels()).catch(() => []) : [],
            ]);
            const models = Array.isArray(modelResult)
                && modelResult.some((entry) => Array.isArray(entry?.models))
                ? modelResult.flatMap((group) => (group.models || []).map((model) => ({
                    ...model,
                    providerId: group.providerId,
                    providerType: group.type || model.providerType,
                })))
                : modelResult;
            const providers = Array.isArray(providerResult)
                ? providerResult
                : (Array.isArray(providerResult?.providers) ? providerResult.providers : []);
            this.dispatch({
                type: "admin/modelProviders/loaded",
                providers,
                models: Array.isArray(models) ? models : [],
                decisionModels: Array.isArray(decisionModels) ? decisionModels : [],
                defaults,
            });
            return { providers, models, defaults, decisionModels: Array.isArray(decisionModels) ? decisionModels : [] };
        } catch (error) {
            this.dispatch({ type: "admin/modelProviders/loadFailed", error: error?.message || String(error) });
            return null;
        }
    }

    /**
     * Drop a failed provider mutation's error. Called when the sheet that
     * raised it closes — the failure was that sheet's, and a banner outliving
     * it describes a change the person already abandoned.
     */
    dismissAdminModelProviderMutationError() {
        this.dispatch({ type: "admin/modelProviders/mutationDismissed" });
    }

    async _runAdminModelProviderMutation(pending, run) {
        this.dispatch({ type: "admin/modelProviders/mutationPending", pending });
        try {
            const result = await run();
            this.dispatch({ type: "admin/modelProviders/mutationDone" });
            await this.refreshAdminModelProviders();
            // A provider or default change can open or close Decision authoring: read it from the server, not the page's start.
            await this.readWorkflowTestMode({ fresh: true });
            return { ok: true, result: result ?? null, error: null };
        } catch (error) {
            const message = error?.message || String(error);
            this.dispatch({ type: "admin/modelProviders/mutationFailed", error: message });
            return { ok: false, result: null, error: message };
        }
    }

    async createAdminProvider({ name, type, credentials, baseUrl = null, shared = false } = {}) {
        const op = shared ? "createProvider" : "createMyProvider";
        if (typeof this.transport[op] !== "function") {
            this.dispatch({ type: "admin/modelProviders/mutationFailed", error: "Provider creation is not available on this transport." });
            return { ok: false, result: null, error: "Provider creation is not available on this transport." };
        }
        return this._runAdminModelProviderMutation("create", () => this.transport[op]({
            name, type, credentials, baseUrl,
        }));
    }

    /**
     * Rotate a provider's key in place.
     *
     * Two ops, one per scope, the same split deleteAdminProvider uses: a
     * personal provider answers to its owner, a shared one to an admin. Both
     * change ONLY the key — the name, type, base URL, defaults, system-session
     * routing and usage history all stay, which is the whole reason this
     * exists rather than delete-and-recreate.
     */
    async updateAdminProviderCredential({ name, credentials, shared = false } = {}) {
        const op = shared ? "updateSharedProviderCredential" : "updateMyProviderCredential";
        if (typeof this.transport[op] !== "function") {
            const error = shared
                ? "Shared provider credential updates are not available on this transport."
                : "Provider credential updates are not available on this transport.";
            this.dispatch({ type: "admin/modelProviders/mutationFailed", error });
            return { ok: false, result: null, error };
        }
        return this._runAdminModelProviderMutation("updateCredential", () =>
            this.transport[op]({ name, credentials }));
    }

    async deleteAdminProvider(name, { shared = false } = {}) {
        const op = shared ? "deleteProvider" : "deleteMyProvider";
        if (typeof this.transport[op] !== "function") {
            return { ok: false, result: null, error: "Provider deletion is not available on this transport." };
        }
        const outcome = await this._runAdminModelProviderMutation("delete", () => this.transport[op](name));
        if (outcome.ok) {
            const text = providerDeletedStatusText(name, outcome.result);
            this.dispatch({ type: "admin/modelProviders/notice", notice: text });
            this.dispatch({ type: "ui/status", text });
        }
        return outcome;
    }

    async setAdminProviderSystemUse(provider, enabled) {
        if (typeof this.transport.setProviderSystemUse !== "function") {
            return { ok: false, result: null, error: "System-use controls are not available on this transport." };
        }
        return this._runAdminModelProviderMutation("systemUse", () => this.transport.setProviderSystemUse({
            provider, enabled: enabled === true,
        }));
    }

    async setAdminModelDefault(scope, choice = null) {
        if (typeof this.transport.setModelDefault !== "function") {
            return { ok: false, result: null, error: "Model defaults are not available on this transport." };
        }
        return this._runAdminModelProviderMutation(`${scope}Default`, () => this.transport.setModelDefault({
            scope,
            provider: choice?.provider ?? null,
            model: choice?.qualifiedName ?? choice?.model ?? null,
            reasoningEffort: choice?.reasoningEffort ?? choice?.defaultReasoningEffort ?? null,
            contextTier: choice?.contextTier ?? choice?.defaultContextTier ?? null,
        }));
    }

    async setAdminSystemModelDefault(choice = null, { restartDisposition = null } = {}) {
        if (typeof this.transport.setSystemModelDefault !== "function") {
            return { ok: false, result: null, error: "The system model default is not available on this transport." };
        }
        return this._runAdminModelProviderMutation("systemDefault", () => this.transport.setSystemModelDefault({
            provider: choice?.provider ?? null,
            model: choice?.qualifiedName ?? choice?.model ?? null,
            reasoningEffort: choice?.reasoningEffort ?? choice?.defaultReasoningEffort ?? null,
            contextTier: choice?.contextTier ?? choice?.defaultContextTier ?? null,
            restartExisting: restartDisposition ? { disposition: restartDisposition } : false,
        }));
    }

    async setAdminSystemAgentModel(agentId, choice) {
        if (typeof this.transport.setSystemSessionModel !== "function") {
            return { ok: false, result: null, error: "System-agent overrides are not available on this transport." };
        }
        return this._runAdminModelProviderMutation("systemOverride", () => this.transport.setSystemSessionModel({
            agentId,
            provider: choice?.provider,
            model: choice?.qualifiedName ?? choice?.model,
            reasoningEffort: choice?.reasoningEffort ?? choice?.defaultReasoningEffort ?? null,
            contextTier: choice?.contextTier ?? choice?.defaultContextTier ?? null,
        }));
    }

    async clearAdminSystemAgentModel(agentId) {
        if (typeof this.transport.clearSystemSessionModel !== "function") {
            return { ok: false, result: null, error: "System-agent overrides are not available on this transport." };
        }
        return this._runAdminModelProviderMutation("systemOverride", () => this.transport.clearSystemSessionModel(agentId));
    }

    beginAdminCreateProvider({ shared = false } = {}) {
        const providers = this.getState().admin?.modelProviders || {};
        const typeId = (providers.models || []).find((model) => /github/i.test(model?.providerId || ""))?.providerId
            || providers.models?.[0]?.providerId
            || "github-copilot";
        const taken = new Set((providers.providers || []).map((provider) => String(provider?.name || "").toLowerCase()));
        const subject = String(this.getState().admin?.profile?.subject || "").replace(/[^A-Za-z0-9]/gu, "").slice(-10).toLowerCase();
        const base = subject ? `ghcp-${subject}` : "my-ghcp";
        let name = base;
        let suffix = 2;
        while (taken.has(name.toLowerCase())) {
            name = `${base}-${suffix}`;
            suffix += 1;
        }
        this.dispatch({ type: "admin/modelProviders/createBegin", name, typeId, shared, mode: "create" });
    }

    beginAdminCreateGithubProvider() {
        this.beginAdminCreateProvider({ shared: false });
    }

    beginAdminUpdateProviderCredential(provider) {
        if (!provider?.name || provider.class === "shared") return;
        this.dispatch({
            type: "admin/modelProviders/createBegin",
            name: provider.name,
            typeId: provider.typeId,
            shared: false,
            mode: "update",
            stage: "credential",
        });
    }

    /** Does the selected provider type authenticate as the worker itself? */
    _adminProviderTypeUsesWorkloadIdentity(typeId) {
        const types = selectAdminConsole(this.getState()).modelProviders?.providerTypes || [];
        return types.find((type) => type.id === typeId)?.usesWorkloadIdentity === true;
    }

    cycleAdminProviderCreateType() {
        const providers = selectAdminConsole(this.getState()).modelProviders;
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving || create.stage !== "name") return;
        const types = providers.providerTypes || [];
        if (!types.length) return;
        const index = Math.max(0, types.findIndex((type) => type.id === create.typeId));
        this.dispatch({ type: "admin/modelProviders/createType", typeId: types[(index + 1) % types.length].id });
    }

    setAdminProviderCreateDraft(draft, cursorIndex = String(draft || "").length) {
        this.dispatch({ type: "admin/modelProviders/createDraft", draft, cursorIndex });
    }

    insertAdminProviderCreateText(text) {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving) return;
        const sanitized = String(text || "").replace(/\r?\n/gu, "");
        const next = insertPromptTextAtCursor(create.draft || "", create.cursorIndex || 0, sanitized);
        this.setAdminProviderCreateDraft(next.prompt, next.cursor);
    }

    deleteAdminProviderCreateChar() {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving) return;
        const next = deletePromptCharBackward(create.draft || "", create.cursorIndex || 0);
        this.setAdminProviderCreateDraft(next.prompt, next.cursor);
    }

    moveAdminProviderCreateCursor(delta) {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving) return;
        const draft = create.draft || "";
        this.setAdminProviderCreateDraft(draft, clampPromptCursor(draft, (create.cursorIndex || 0) + delta));
    }

    moveAdminProviderCreateCursorToBoundary(kind) {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving) return;
        const draft = create.draft || "";
        this.setAdminProviderCreateDraft(draft, kind === "start" ? 0 : draft.length);
    }

    advanceAdminProviderCreate() {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving || create.stage !== "name") return;
        const name = String(create.draft || "").trim();
        if (!name || name.length > 64 || !/^[A-Za-z0-9._-]+$/u.test(name)) {
            this.dispatch({ type: "admin/modelProviders/createFailed", error: "Use 1-64 letters, numbers, dots, dashes, or underscores for the provider name." });
            return;
        }
        this.dispatch({ type: "admin/modelProviders/createCredential", name });
    }

    async saveAdminProviderCreate() {
        const create = this.getState().admin?.modelProviders?.create;
        if (!create?.editing || create.saving || create.stage !== "credential") return;
        // A workload-identity type has no key to type. The stage is still
        // reached — it is where the person confirms — but the draft is empty
        // by design, so demanding a credential would make the type
        // unusable from this screen.
        const workloadIdentity = this._adminProviderTypeUsesWorkloadIdentity(create.typeId);
        const credential = String(create.draft || "").trim();
        if (!credential && !workloadIdentity) {
            this.dispatch({ type: "admin/modelProviders/createFailed", error: "Enter a provider credential." });
            return;
        }
        const input = {
            name: create.name,
            type: create.typeId,
            credentials: workloadIdentity
                ? { kind: "workloadIdentity" }
                : /github/i.test(create.typeId) ? { githubToken: credential } : { apiKey: credential },
            // It runs on the worker's identity, which belongs to the
            // organization, so it can only be shared. The server refuses a
            // personal one; asking for it here would only earn an error.
            shared: workloadIdentity ? true : create.shared === true,
        };
        // Clear the credential from shared state before any network await.
        this.dispatch({ type: "admin/modelProviders/createSaving" });
        const outcome = create.mode === "update"
            ? await this.updateAdminProviderCredential({ name: input.name, credentials: input.credentials })
            : await this.createAdminProvider(input);
        this.dispatch(outcome?.ok
            ? { type: "admin/modelProviders/createEnd" }
            : { type: "admin/modelProviders/createFailed", error: outcome?.error });
    }

    cancelAdminProviderCreate() {
        this.dispatch({ type: "admin/modelProviders/createEnd" });
    }

    setAdminModelProviderSelection({ focus, providerName, agentId } = {}) {
        this.dispatch({ type: "admin/modelProviders/select", focus, providerName, agentId });
    }

    setAdminModelProviderPage(page) {
        if (page === "shared" && !this.getState().admin?.profile?.isAdmin) return;
        this.dispatch({ type: "admin/modelProviders/page", page });
    }

    stepAdminModelProviderSelection(delta) {
        const view = selectAdminConsole(this.getState()).modelProviders;
        const focus = view.selection?.focus === "agents" ? "agents" : "providers";
        const rows = focus === "agents"
            ? view.systemAgentRoutes
            : (view.page === "shared" ? view.sharedProviders : view.myProviders);
        if (!rows.length) return;
        const selectedId = focus === "agents" ? view.selection?.agentId : view.selection?.providerName;
        let index = rows.findIndex((row) => (focus === "agents" ? row.agentId : row.name) === selectedId);
        if (index < 0) index = 0;
        const next = rows[(index + delta + rows.length) % rows.length];
        this.setAdminModelProviderSelection(focus === "agents"
            ? { focus, agentId: next.agentId }
            : { focus, providerName: next.name });
    }

    async toggleSelectedAdminProviderSystemUse() {
        const view = selectAdminConsole(this.getState()).modelProviders;
        const provider = view.myProviders.find((row) => row.name === view.selection?.providerName);
        if (!provider || !this.getState().admin?.profile?.isAdmin) return;
        return this.setAdminProviderSystemUse(provider.name, !provider.systemUseEnabled);
    }

    async deleteSelectedAdminProvider() {
        const providers = selectAdminConsole(this.getState()).modelProviders;
        const selected = [...providers.myProviders, ...providers.sharedProviders]
            .find((provider) => provider.name === providers.selection?.providerName);
        if (!selected) return;
        return this.deleteAdminProvider(selected.name, { shared: selected.class === "shared" });
    }

    requestDeleteSelectedAdminProvider() {
        const providers = selectAdminConsole(this.getState()).modelProviders;
        const selected = [...providers.myProviders, ...providers.sharedProviders]
            .find((provider) => provider.name === providers.selection?.providerName);
        if (!selected) return;
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "confirm",
                title: "Delete Model Provider",
                message: providerDeleteConfirmText(selected.name),
                confirmLabel: "Delete Provider",
                action: "deleteAdminProvider",
                previousFocus: FOCUS_REGIONS.ADMIN,
            },
        });
    }

    async cycleAdminModelDefault(scope, { restartDisposition = null } = {}) {
        // The defaults were never read: a cycle would start from an empty value and overwrite the real one.
        if (!this.getState().admin?.modelProviders?.defaults) {
            const error = "The model defaults could not be read. Reload them before changing a default.";
            this.dispatch({ type: "admin/modelProviders/mutationFailed", error });
            return { ok: false, result: null, error };
        }
        const providers = selectAdminConsole(this.getState()).modelProviders;
        const choices = scope === "user" ? providers.userChoices
            : scope === "cluster" ? providers.clusterChoices
                : scope === "cluster_decision" ? providers.decisionChoices : providers.systemChoices;
        const current = scope === "user" ? providers.mySessionDefault?.configured?.model
            : scope === "cluster" ? providers.clusterSessionDefault?.configured?.model
                : scope === "cluster_decision" ? providers.clusterDecisionDefault?.configured?.model
                    : providers.systemSessionDefault?.configured?.model;
        if (scope === "cluster_decision" && current && choices.length === 0) {
            return this.setAdminModelDefault(scope, null);
        }
        const values = [null, ...choices];
        const index = Math.max(0, values.findIndex((choice) => choice?.qualifiedName === current));
        const next = values[(index + 1) % values.length];
        if (scope === "system") return this.setAdminSystemModelDefault(next, { restartDisposition });
        return this.setAdminModelDefault(scope, next);
    }

    async cycleSelectedAdminSystemAgentOverride() {
        const providers = selectAdminConsole(this.getState()).modelProviders;
        const route = providers.systemAgentRoutes.find((row) => row.agentId === providers.selection?.agentId)
            || providers.systemAgentRoutes[0];
        if (!route) return;
        const values = [null, ...providers.systemChoices];
        const current = route.override?.model || null;
        const index = Math.max(0, values.findIndex((choice) => choice?.qualifiedName === current));
        const next = values[(index + 1) % values.length];
        return next
            ? this.setAdminSystemAgentModel(route.agentId, next)
            : this.clearAdminSystemAgentModel(route.agentId);
    }

    // ── Packages (Admin → Packages) ──────────────────────────────

    /**
     * Filter the package list already in the browser. Does not load packages.
     */
    setAdminPackageQuery(query, field) {
        this.dispatch({
            type: "admin/packages/query",
            query: String(query ?? ""),
            ...(field == null ? {} : { field }),
        });
    }

    setAdminSection(section) {
        this.dispatch({ type: "admin/section", section });
        if (section === "features") void this.refreshFeatureFlags();
        if (section === "motd") void this.refreshAdminMotds();
        if (section === "connected") void this.refreshConnectedSessions();
        if (section === "providers") {
            const providers = this.getState().admin?.modelProviders;
            if (!providers?.fetchedAt) void this.refreshAdminModelProviders().catch(() => {});
        }
        if (section === "packages") {
            const pkgs = this.getState().admin?.packages;
            if (!pkgs?.fetchedAt) void this.refreshAdminAgentPackages().catch(() => {});
        }
        if (section === "workers") {
            // Always refetch on entry: liveness is heartbeat recency, so rows
            // fetched minutes ago render as a dead fleet ("0 live").
            void this.refreshAdminWorkers().catch(() => {});
        }
        if (section === "sandboxes") {
            void this.refreshAdminToolsSandboxes().catch(() => {});
        }
    }

    _patchAdminSandboxes(patch) {
        this.dispatch({ type: "admin/sandboxes/patch", patch });
    }

    setAdminToolsSandboxPage(page) {
        const next = typeof page === "string" && page ? page : "mine";
        this._patchAdminSandboxes({ page: next });
    }

    /**
     * An answer counts only for the question that is still open. `place`: what the answer fills. The function that comes back says
     * whether no later question for this place was asked and, with `dialog`, whether the dialog it was asked in is still open.
     */
    openQuestion(place, { dialog = false } = {}) {
        this._questions ??= {};
        const number = this._questions[place] = (this._questions[place] || 0) + 1;
        const dialogNow = () => `${this._closedDialogs || 0} ${this.getState().ui.modal?.type}`;
        const asked = dialog ? dialogNow() : null;
        return () => this._questions[place] === number && (!dialog || dialogNow() === asked);
    }

    async setAdminToolsSandboxIncludeDeleted(...args) {
        return (await loadToolsSandboxAdmin()).setAdminToolsSandboxIncludeDeleted(this, ...args);
    }

    async dismissAdminToolsSandboxMutationError(...args) {
        return (await loadToolsSandboxAdmin()).dismissAdminToolsSandboxMutationError(this, ...args);
    }

    async refreshAdminToolsSandboxes(options = {}) {
        const state = this.getState();
        const sb = state.admin?.sandboxes || {};
        const includeDeleted = options.includeDeleted !== undefined
            ? Boolean(options.includeDeleted)
            : Boolean(sb.includeDeleted);
        const isAdmin = Boolean(state.admin?.profile?.isAdmin);
        const isOpen = this.openQuestion("adminSandboxes");
        this._patchAdminSandboxes({ loading: true, error: null, includeDeleted });
        try {
            const caps = this.syncToolsSandboxCapabilities();
            const nullDefs = { deployment: { kind: "null" }, user: null, effective: { kind: "null" } };
            const [profilesRes, sandboxesRes] = await Promise.all([
                typeof this.transport.listToolsSandboxProfiles === "function"
                    ? this.transport.listToolsSandboxProfiles()
                    : { profiles: [], defaults: nullDefs },
                typeof this.transport.listToolsSandboxes === "function"
                    ? this.transport.listToolsSandboxes({ includeDeleted })
                    : { sandboxes: [] },
            ]);
            const defaults = profilesRes?.defaults || nullDefs;
            let contributions = [];
            let contributionsError = null;
            const shouldFetchContributions = isAdmin
                && typeof this.transport.listAdminContributions === "function"
                && (!caps || caps.hasAdminContributions !== false);
            if (shouldFetchContributions) {
                try {
                    const extRes = await this.transport.listAdminContributions();
                    contributions = Array.isArray(extRes?.contributions) ? extRes.contributions : [];
                } catch (extErr) {
                    contributionsError = formatToolsSandboxRefusal(extErr);
                }
            }
            if (!isOpen()) return { ok: true };
            const list = Array.isArray(sandboxesRes?.sandboxes) ? sandboxesRes.sandboxes : [];
            const selectedId = this.getState().admin?.sandboxes?.selectedSandboxId;
            const stillPresent = Boolean(selectedId && list.some((row) => row.sandboxId === selectedId));
            if (selectedId && !stillPresent) this.openQuestion("adminSandboxDetail");
            this._patchAdminSandboxes({
                loading: false,
                error: null,
                enabled: profilesRes?.enabled ?? null,
                profiles: Array.isArray(profilesRes?.profiles) ? profilesRes.profiles : [],
                defaults,
                list,
                selectedSandboxId: stillPresent ? selectedId : null,
                ...(stillPresent ? {} : { detail: null, detailLoading: false, detailError: null }),
                contributions,
                contributionsLoading: false,
                contributionsError,
                fetchedAt: Date.now(),
            });
            if (stillPresent) {
                await this.inspectAdminToolsSandbox(selectedId);
            }
            return { ok: true };
        } catch (error) {
            const refusal = formatToolsSandboxRefusal(error);
            if (isOpen()) this._patchAdminSandboxes({ loading: false, error: refusal });
            return { ok: false, error: refusal };
        }
    }

    async inspectAdminToolsSandbox(sandboxId) {
        const isOpen = this.openQuestion("adminSandboxDetail");
        if (!sandboxId) {
            this._patchAdminSandboxes({ selectedSandboxId: null, detail: null, detailLoading: false, detailError: null });
            return { ok: true, detail: null };
        }
        if (typeof this.transport.getToolsSandbox !== "function") {
            const refusal = formatToolsSandboxRefusal("Sandbox inspection is not available.");
            this._patchAdminSandboxes({ detailLoading: false, detailError: refusal });
            return { ok: false, error: refusal };
        }
        const shown = this.getState().admin?.sandboxes?.detail;
        this._patchAdminSandboxes({
            selectedSandboxId: sandboxId, detail: shown?.sandboxId === sandboxId ? shown : null, detailLoading: true, detailError: null,
        });
        try {
            const detail = await this.transport.getToolsSandbox(sandboxId);
            if (isOpen()) {
                const current = this.getState().admin.sandboxes;
                const wsLabel = formatToolsSandboxWorkspace(detail?.workspace).checkoutLabel;
                const workspacesById = wsLabel
                    ? { ...(current.workspacesById || {}), [sandboxId]: wsLabel }
                    : (current.workspacesById || {});
                this._patchAdminSandboxes({ detail, detailLoading: false, detailError: null, workspacesById });
            }
            return { ok: true, detail };
        } catch (error) {
            const refusal = formatToolsSandboxRefusal(error);
            if (isOpen()) this._patchAdminSandboxes({ detailLoading: false, detailError: refusal });
            return { ok: false, error: refusal };
        }
    }

    async _runSandboxMutation(pending, run, { refreshOnVersionConflict = false, extra = null, op = null, unavailable = null } = {}) {
        if (op && typeof this.transport[op] !== "function") {
            return { ok: false, error: formatToolsSandboxRefusal(unavailable || "Action is not available.") };
        }
        this._patchAdminSandboxes({ mutation: { pending, error: null } });
        try {
            const out = await run();
            this._patchAdminSandboxes({ mutation: { pending: null, error: null } });
            return { ok: true, ...out, ...(extra || {}) };
        } catch (error) {
            const refusal = formatToolsSandboxRefusal(error);
            this._patchAdminSandboxes({ mutation: { pending: null, error: refusal } });
            if (refreshOnVersionConflict && refusal.code === "VERSION_CONFLICT") {
                await this.refreshAdminToolsSandboxes();
            }
            return { ok: false, error: refusal, ...(extra || {}) };
        }
    }

    async createAdminToolsSandbox(...args) {
        return (await loadToolsSandboxAdmin()).createAdminToolsSandbox(this, ...args);
    }

    async detachAdminToolsSandboxSession(...args) {
        return (await loadToolsSandboxAdmin()).detachAdminToolsSandboxSession(this, ...args);
    }

    async deleteAdminToolsSandbox(...args) {
        return (await loadToolsSandboxAdmin()).deleteAdminToolsSandbox(this, ...args);
    }

    async retireAdminToolsSandbox(...args) {
        return (await loadToolsSandboxAdmin()).retireAdminToolsSandbox(this, ...args);
    }

    async setAdminToolsSandboxDefault(...args) {
        return (await loadToolsSandboxAdmin()).setAdminToolsSandboxDefault(this, ...args);
    }

    async invokeAdminContributionOperation(...args) {
        return (await loadToolsSandboxAdmin()).invokeAdminContributionOperation(this, ...args);
    }

    /** Settings "Connected sessions": load the owner's session trees that hold their token. */
    async refreshConnectedSessions() {
        if (this.getState().admin?.connectedSessions?.available !== true) return;
        const seq = this._connectedSessionsReadSeq = (this._connectedSessionsReadSeq || 0) + 1;
        this.dispatch({ type: "admin/connectedSessions", patch: { loading: true, error: null } });
        try {
            const result = await this.transport.listIdentityTokens();
            if (seq !== this._connectedSessionsReadSeq) return;
            this.dispatch({ type: "admin/connectedSessions", patch: { loading: false, fetchedAt: Date.now(),
                rows: (Array.isArray(result?.rows) ? result.rows : []).map(pickConnectedSessionRow) } });
        } catch (error) {
            if (seq !== this._connectedSessionsReadSeq) return;
            this.dispatch({ type: "admin/connectedSessions", patch: { loading: false,
                error: identityRefusalText(error) ?? "Could not load your connected sessions. Try again." } });
        }
    }

    /** Inspector "As you": load the calls made as the owner in an owner-bound session's tree. Display fields only. */
    async refreshIdentityToolCalls(sessionId = this.getState().sessions.activeSessionId) {
        const id = String(sessionId ?? "");
        if (!id || !identityToolCallsTabVisible(this.getState().sessions.byId?.[id], this.transport, this.getState().auth?.principal)) return;
        this.dispatch({ type: "identityToolCalls/patch", sessionId: id, patch: { loading: true, error: null } });
        try {
            const result = await this.transport.listIdentityToolCalls(id);
            this.dispatch({ type: "identityToolCalls/patch", sessionId: id, patch: { loading: false, error: null, fetchedAt: Date.now(),
                rows: (Array.isArray(result?.calls) ? result.calls : []).map(pickIdentityToolCallRow) } });
        } catch {
            this.dispatch({ type: "identityToolCalls/patch", sessionId: id, patch: { loading: false, error: IDENTITY_TOOL_CALLS_LOAD_FAILED } });
        }
    }

    /** Revoke the owner's token for one session tree, then drop its row. */
    async revokeConnectedSession(sessionId) {
        const id = String(sessionId ?? "");
        if (!id || this.getState().admin?.connectedSessions?.busy) return;
        await this._connectedSessionsRevoke(() => this.transport.revokeIdentityToken(id), (rows) => rows.filter((row) => row.sessionId !== id));
    }

    /** Revoke the owner's token for every session tree. */
    async revokeAllConnectedSessions() {
        if (this.getState().admin?.connectedSessions?.busy) return;
        await this._connectedSessionsRevoke(() => this.transport.revokeAllIdentityTokens(), () => []);
    }

    async _connectedSessionsRevoke(call, keep) {
        this.dispatch({ type: "admin/connectedSessions", patch: { busy: true, error: null } });
        let result;
        try {
            result = await call();
        } catch (error) {
            this.dispatch({ type: "admin/connectedSessions", patch: { busy: false,
                error: identityRefusalText(error) ?? "The revoke did not finish. Try again." } });
            return;
        }
        // The revoke takes effect at once; the server then removes the rows in the background.
        // Reads begun before that acknowledgement must not restore revoked rows or obsolete errors.
        this._connectedSessionsReadSeq = (this._connectedSessionsReadSeq || 0) + 1;
        const rows = keep(this.getState().admin?.connectedSessions?.rows ?? []);
        this.dispatch({ type: "admin/connectedSessions", patch: { busy: false, loading: false, rows,
            revoke: { state: "revoking", auditFailed: result?.audit === "failed" } } });
        await this._connectedSessionsAwaitSweep();
    }

    /** Poll the owner's revoke status until the server's sweep finishes ("Revoking…" → "Revoked"). */
    async _connectedSessionsAwaitSweep() {
        if (typeof this.transport.getIdentityTokenRevokeStatus !== "function") return;
        const pollMs = Number.isFinite(this._connectedSessionsRevokePollMs) ? this._connectedSessionsRevokePollMs : 1_000;
        for (let attempt = 0; attempt < 60; attempt += 1) {
            if (pollMs > 0) await new Promise((resolve) => setTimeout(resolve, pollMs));
            else await Promise.resolve();
            let status;
            try { status = await this.transport.getIdentityTokenRevokeStatus(); } catch { continue; }
            if (status?.state === "revoked" || status?.state === "none") {
                const current = this.getState().admin?.connectedSessions?.revoke ?? {};
                this.dispatch({ type: "admin/connectedSessions", patch: { revoke: { ...current, state: "revoked" } } });
                return;
            }
        }
    }

    async selectFeatureScope(mode, userId = null) {
        if (!["mine", "cluster", "users"].includes(mode)) return;
        if (this.getState().admin?.features?.saving || mode !== "mine" && !this._featureIsAdmin()) return;
        if (mode === "users" && userId !== null && (!Number.isSafeInteger(userId) || userId <= 0)) return;
        this.dispatch({ type: "admin/features", patch: { mode, userId: mode === "users" ? userId : null,
            data: null, error: null, notice: null, fetchedAt: null, dirtyDrafts: {} } });
        await this.refreshFeatureFlags();
    }

    _motdContext() {
        const state = this.getState();
        const principal = motdPrincipal(state);
        return JSON.stringify([state.motd.generation, principal?.provider, principal?.subject]);
    }
    async _motdRequest(read, timeoutMs = 10_000) {
        let timeout;
        const abort = new AbortController();
        try {
            return await Promise.race([Promise.resolve().then(() => read(abort.signal)), new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    abort.abort();
                    reject(new Error("Message request timed out. Retry or refresh."));
                }, timeoutMs);
                timeout?.unref?.();
            })]);
        } finally { clearTimeout(timeout); }
    }
    async _motdPictures(message, { both = false, force = false, mobile = this.getState().ui.sessionViewDevice === "mobile" } = {}) {
        if (!message) return {};
        if (typeof this.transport.getMotdImage !== "function") return this.getState().motd.images[message.motdId] || {};
        const context = this._motdContext(), id = message.motdId;
        this._motdPictureReads ??= new Map();
        for (const variant of both ? ["desktop", "mobile"] : [mobile ? "mobile" : "desktop"]) {
            if (context !== this._motdContext()) break;
            const key = JSON.stringify([context, id, variant]);
            const pending = this._motdPictureReads.get(key);
            if (pending) { await pending; continue; }
            const cached = this.getState().motd.images[id] || {};
            if (cached[variant] || !(variant === "mobile" ? message.hasMobileImage || message.hasImage : message.hasImage)) continue;
            if (variant === "mobile" && !message.hasMobileImage && cached.desktop) {
                this.dispatch({ type: "motd/patch", patch: { images: { ...this.getState().motd.images, [id]: { ...cached, mobile: cached.desktop } } } });
                continue;
            }
            const now = Date.now();
            if (!force && cached.attempted?.[variant] !== undefined && now - cached.attempted[variant] < 300_000) continue;
            this.dispatch({ type: "motd/patch", patch: { images: { ...this.getState().motd.images,
                [id]: { ...cached, attempted: { ...cached.attempted, [variant]: now } } } } });
            const loading = (async () => {
                try {
                    const picture = await this._motdRequest(signal => this.transport.getMotdImage(id, variant === "mobile", { signal }), 60_000);
                    if (context !== this._motdContext() || this.getState().motd.images[id]?.attempted?.[variant] !== now) return;
                    const latest = this.getState().motd.images[id];
                    this.dispatch({ type: "motd/patch", patch: { images: { ...this.getState().motd.images,
                        [id]: { ...latest, [variant]: picture,
                            ...(variant === "mobile" && !message.hasMobileImage ? { desktop: picture } : {}),
                            failures: { ...latest.failures, [variant]: false } } } } });
                } catch (error) {
                    if (context !== this._motdContext() || this.getState().motd.images[id]?.attempted?.[variant] !== now) return;
                    const latest = this.getState().motd.images[id];
                    this.dispatch({ type: "motd/patch", patch: { error: error?.message || String(error), images: {
                        ...this.getState().motd.images, [id]: { ...latest, failures: { ...latest.failures, [variant]: true } } } } });
                }
            })();
            this._motdPictureReads.set(key, loading);
            try { await loading; }
            finally { if (this._motdPictureReads.get(key) === loading) this._motdPictureReads.delete(key); }
        }
        return this.getState().motd.images[id] || {};
    }
    _pruneMotdPictures(current) {
        const state = this.getState();
        const keep = new Set([current?.motdId, state.admin.motds.today?.motdId, state.motd.preview?.motdId,
            state.admin.motds.duplicatingId,
            ...state.admin.motds.expandedIds]);
        return Object.fromEntries(Object.entries(state.motd.images).filter(([id]) => keep.has(id)));
    }
    async refreshMotd() {
        if (!canReadMotd(this.getState()) || typeof this.transport.getCurrentMotd !== "function") return;
        const state = this.getState().motd;
        const now = Date.now();
        if (state.reading || state.readAt !== null && now - state.readAt < MOTD_REFRESH_MS) {
            if (state.current) void this._motdPictures(state.current);
            return;
        }
        const context = this._motdContext();
        const serial = this._motdCurrentReadSerial = (this._motdCurrentReadSerial || 0) + 1;
        this.dispatch({ type: "motd/patch", patch: { reading: true, readAt: now } });
        try {
            for (const id of state.pendingDismissals) await this._persistMotdDismissal(id);
            if (context !== this._motdContext() || serial !== this._motdCurrentReadSerial) return;
            const message = await this._motdRequest(() => this.transport.getCurrentMotd());
            if (context !== this._motdContext() || serial !== this._motdCurrentReadSerial) return;
            const current = isMotdMessage(message) && !this.getState().motd.dismissed.includes(message.motdId) ? message : null;
            // Publish null/deletion before fetching a picture, which may fail.
            this.dispatch({ type: "motd/patch", patch: { current, error: null,
                images: this._pruneMotdPictures(current) } });
            if (current) void this._motdPictures(current);
        } catch (error) {
            if (context === this._motdContext() && serial === this._motdCurrentReadSerial) this.dispatch({ type: "motd/patch", patch: { error: error?.message || String(error) } });
        } finally {
            if (context === this._motdContext() && serial === this._motdCurrentReadSerial) this.dispatch({ type: "motd/patch", patch: { reading: false } });
        }
    }
    async _persistMotdDismissal(motdId) {
        const context = this._motdContext();
        try {
            await this._motdRequest(() => this.transport.dismissMotd(motdId));
            if (context === this._motdContext()) this.dispatch({ type: "motd/patch", patch: {
                pendingDismissals: this.getState().motd.pendingDismissals.filter(id => id !== motdId), error: null } });
        } catch (error) {
            if (context === this._motdContext()) {
                this.dispatch({ type: "motd/patch", patch: { error: error?.message || String(error) } });
                this.dispatch({ type: "ui/status", text: "The message is hidden. Its saved dismissal will retry on the next refresh." });
            }
        }
    }
    /** Close an admin preview. Never records a dismissal. */
    closeMotdPreview() {
        if (!this.getState().motd.preview) return;
        this.dispatch({ type: "motd/patch", patch: { preview: null, previewMobile: false } });
    }
    async dismissCurrentMotd() {
        const state = this.getState();
        if (state.motd.preview) {
            this.closeMotdPreview();
            return;
        }
        const id = state.motd.current?.motdId;
        if (!id) return;
        this.dispatch({ type: "motd/dismiss", motdId: id });
        await this._persistMotdDismissal(id);
    }
    setMotdDraft(patch) {
        if (!this._featureIsAdmin() || this.getState().admin.motds.saving || this.getState().admin.motds.duplicatingId) return;
        const current = this.getState().admin.motds.draft;
        const next = { ...current, ...patch };
        if (patch.startMode === "custom" && !next.startDate) next.startDate = motdLocalParts(Date.now()).date;
        if (patch.endMode === "custom" && !next.endDate) next.endDate = motdLocalParts(Date.now() + 86_400_000).date;
        if (["endMode", "endDate", "endTime"].some(key => patch[key] !== undefined && patch[key] !== current[key])) delete next.copiedEnd;
        this.dispatch({ type: "admin/motds", patch: { draft: next, retry: null, error: null, notice: null } });
    }
    async duplicateAdminMotd(motdId) {
        const state = this.getState().admin.motds;
        if (!canReadMotd(this.getState()) || !this._featureIsAdmin() || state.saving || state.duplicatingId) return false;
        const message = state.history.find(row => row.motdId === motdId)
            || (state.today?.motdId === motdId ? state.today : null);
        if (!message) {
            this.dispatch({ type: "admin/motds", patch: { error: "The source message is no longer in the loaded history." } });
            return false;
        }
        const context = this._motdContext();
        this.dispatch({ type: "admin/motds", patch: { duplicatingId: motdId, error: null } });
        try {
            const pictures = await this._motdPictures(message, { both: true, force: true });
            if (context !== this._motdContext() || !this._featureIsAdmin()) return false;
            const draft = duplicateMotdDraft(message, pictures, Date.now());
            this.dispatch({ type: "admin/motds", patch: { draft, retry: null, notice: null,
                copyNotice: `Copied from message ${motdId}. Edit it before you click Publish.`,
                draftFocusVersion: this.getState().admin.motds.draftFocusVersion + 1 } });
            return true;
        } catch (error) {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { error: error?.message || String(error) } });
            return false;
        } finally {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { duplicatingId: null } });
        }
    }
    async refreshAdminMotds({ older = false, afterMutation = false } = {}) {
        if (!canReadMotd(this.getState()) || typeof this.transport.listMotds !== "function") return;
        const state = this.getState().admin.motds;
        if (state.loading && !afterMutation) return;
        const context = this._motdContext();
        const serial = this._motdAdminReadSerial = (this._motdAdminReadSerial || 0) + 1;
        this.dispatch({ type: "admin/motds", patch: { loading: true, error: null } });
        try {
            const before = older ? state.history.at(-1)?.motdId : undefined;
            const rows = await this._motdRequest(() => this.transport.listMotds(50, before));
            if (context !== this._motdContext() || serial !== this._motdAdminReadSerial || !canReadMotd(this.getState())) return;
            const history = older ? [...this.getState().admin.motds.history, ...rows] : rows;
            const today = history.find(m => m.status === "live") || null;
            const expandedIds = this.getState().admin.motds.expandedIds.filter(id => history.some(row => row.motdId === id));
            this.dispatch({ type: "admin/motds", patch: { history, today, expandedIds, hasMore: rows.length === 50, fetchedAt: Date.now() } });
            if (today) void this._motdPictures(today);
        } catch (error) {
            if (context === this._motdContext() && serial === this._motdAdminReadSerial) this.dispatch({ type: "admin/motds", patch: { error: error?.message || String(error) } });
        } finally {
            if (context === this._motdContext() && serial === this._motdAdminReadSerial) this.dispatch({ type: "admin/motds", patch: { loading: false } });
        }
    }
    previewMotd(message, { mobile = false } = {}) {
        if (!canReadMotd(this.getState()) || !message) return;
        if (message.motdId === "draft" && !this._featureIsAdmin()) {
            this.dispatch({ type: "admin/motds", patch: { error: "Only admins can preview an unpublished draft." } });
            return;
        }
        this.dispatch({ type: "motd/patch", patch: { preview: message, previewMobile: mobile } });
        if (!message.pictures) void this._motdPictures(message, { mobile });
    }
    setMotdHistoryExpanded(motdId, expanded) {
        if (!canReadMotd(this.getState())) return;
        const state = this.getState().admin.motds;
        if (state.expandedIds.includes(motdId) === expanded) return;
        const row = state.history.find(message => message.motdId === motdId);
        if (!row) {
            this.dispatch({ type: "admin/motds", patch: { error: "This message is no longer in the loaded history." } });
            return;
        }
        const expandedIds = expanded ? [...state.expandedIds, motdId] : state.expandedIds.filter(id => id !== motdId);
        this.dispatch({ type: "admin/motds", patch: { expandedIds } });
        if (expanded) void this._motdPictures(row);
        else this.dispatch({ type: "motd/patch", patch: { images: this._pruneMotdPictures(this.getState().motd.current) } });
    }
    async createAdminMotd() {
        if (!this._featureIsAdmin() || this.getState().admin.motds.saving || this.getState().admin.motds.duplicatingId) return;
        const context = this._motdContext();
        const state = this.getState().admin.motds;
        const draft = state.draft;
        const window = motdDraftWindow(draft);
        const fingerprint = JSON.stringify(draft);
        const unchangedRetry = state.retry?.fingerprint === fingerprint;
        if ([draft.image, draft.mobileImage].some(picture => picture && !picture.alt?.trim())) {
            this.dispatch({ type: "admin/motds", patch: { error: "Picture alt text is required before publishing." } });
            return;
        }
        if (!draft.bodyMd.trim() || !["now", "custom"].includes(draft.startMode)
            || !["never", "hour", "day", "week", "custom"].includes(draft.endMode)
            || !unchangedRetry && (!Number.isFinite(window.from) || window.to !== null
                && (!Number.isFinite(window.to) || window.to <= Date.now() || window.to <= window.from))) {
            this.dispatch({ type: "admin/motds", patch: { error: "Enter a markdown body and valid schedule. An end, if set, must be in the future and after the start." } });
            return;
        }
        const input = { ...(draft.startMode === "custom" ? { startsAt: new Date(window.from).toISOString() } : {}),
            ...(window.to !== null ? { endsAt: new Date(window.to).toISOString() } : {}), bodyMd: draft.bodyMd,
            ...(draft.mobileBodyMd?.trim() ? { mobileBodyMd: draft.mobileBodyMd } : {}),
            imagePlacement: draft.imagePlacement, ...(draft.image ? { image: draft.image } : {}),
            ...(draft.mobileImage ? { mobileImage: draft.mobileImage } : {}) };
        const retry = state.retry?.fingerprint === fingerprint ? state.retry
            : { fingerprint, input, requestId: motdRequestId() };
        this._motdAdminReadSerial = (this._motdAdminReadSerial || 0) + 1;
        this.dispatch({ type: "admin/motds", patch: { saving: true, loading: false, error: null, retry } });
        try {
            await this._motdRequest(signal => this.transport.createMotd({ ...retry.input, requestId: retry.requestId }, { signal }), 60_000);
            if (context !== this._motdContext() || !this._featureIsAdmin()) return;
            this.dispatch({ type: "admin/motds", patch: { retry: null, copyNotice: null, notice: "Message published.",
                draft: createMotdDraft() } });
            await this.refreshAdminMotds({ afterMutation: true });
        } catch (error) {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { error: error?.message || String(error) } });
        } finally {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { saving: false } });
        }
    }
    async deleteAdminMotd(motdId) {
        // Not while a Duplicate is filling the draft: the two would race.
        if (!this._featureIsAdmin() || this.getState().admin.motds.saving || this.getState().admin.motds.duplicatingId) return;
        const context = this._motdContext();
        this._motdAdminReadSerial = (this._motdAdminReadSerial || 0) + 1;
        this._motdCurrentReadSerial = (this._motdCurrentReadSerial || 0) + 1;
        this.dispatch({ type: "motd/patch", patch: { reading: false } });
        this.dispatch({ type: "admin/motds", patch: { saving: true, loading: false, error: null } });
        try {
            await this._motdRequest(() => this.transport.deleteMotd(motdId));
            if (context !== this._motdContext() || !this._featureIsAdmin()) return;
            this._motdCurrentReadSerial = (this._motdCurrentReadSerial || 0) + 1;
            const motd = this.getState().motd, admin = this.getState().admin.motds;
            const images = { ...motd.images }; delete images[motdId];
            this.dispatch({ type: "motd/patch", patch: { reading: false, current: motd.current?.motdId === motdId ? null : motd.current,
                preview: motd.preview?.motdId === motdId ? null : motd.preview, images } });
            this.dispatch({ type: "admin/motds", patch: { history: admin.history.filter(m => m.motdId !== motdId),
                expandedIds: admin.expandedIds.filter(id => id !== motdId),
                today: admin.today?.motdId === motdId ? null : admin.today, notice: "Message deleted." } });
            await this.refreshAdminMotds({ afterMutation: true });
        } catch (error) {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { error: error?.message || String(error) } });
        } finally {
            if (context === this._motdContext()) this.dispatch({ type: "admin/motds", patch: { saving: false } });
        }
    }

    _featureIsAdmin() {
        const state = this.getState();
        const role = state.auth?.authorization?.role;
        return state.admin?.profile?.isAdmin === true && (!role || role === "admin" || role === "anonymous");
    }

    _featureContext() {
        const state = this.getState();
        const features = state.admin.features;
        return JSON.stringify([features.generation, features.mode, features.userId,
            state.auth?.principal?.provider, state.auth?.principal?.subject, state.auth?.authorization?.role,
            state.admin.profile?.provider, state.admin.profile?.subject, state.admin.profile?.isAdmin]);
    }

    async _featureRequest(read) {
        let timeout;
        try {
            return await Promise.race([Promise.resolve().then(read), new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error("Feature request timed out. Retry or refresh the settings.")), 10_000);
                timeout?.unref?.();
            })]);
        } finally { clearTimeout(timeout); }
    }

    async refreshFeatureFlagsIfStale() {
        const admin = this.getState().admin;
        const features = admin?.features;
        if (!admin?.visible || admin.section !== "features" || features?.loading || features?.saving
            || Object.keys(features?.dirtyDrafts || {}).length
            || features?.fetchedAt && Date.now() - features.fetchedAt < 20_000) return;
        await this.refreshFeatureFlags({ background: true });
    }

    setFeatureDraftDirty(featureKey, dirty) {
        const dirtyDrafts = { ...this.getState().admin.features.dirtyDrafts };
        if (dirty) dirtyDrafts[featureKey] = true;
        else delete dirtyDrafts[featureKey];
        this.dispatch({ type: "admin/features", patch: { dirtyDrafts } });
    }

    _featureDraftKey(featureKey) {
        const features = this.getState().admin.features;
        return JSON.stringify([features.mode, features.mode === "users" ? features.userId : null, featureKey]);
    }

    getFeatureDraft(featureKey) {
        return this.getState().admin.features.drafts?.[this._featureDraftKey(featureKey)];
    }

    getFeatureDraftCount(mode) {
        return Object.values(this.getState().admin.features.drafts || {}).filter(draft => draft.mode === mode).length;
    }

    setFeatureDraft(featureKey, values) {
        const features = this.getState().admin.features;
        if (features.saving || features.mode !== "mine" && !this._featureIsAdmin()
            || features.mode === "users" && !features.userId) return;
        const flag = features.data?.flags?.find(item => item.featureKey === featureKey);
        // An always-on row (server field alwaysOn) has no settings to edit.
        if (!flag?.supported || flag.alwaysOn === true) return;
        const key = this._featureDraftKey(featureKey);
        const existing = features.drafts?.[key];
        const stored = features.mode === "cluster" ? flag.cluster : flag.user;
        // Null is an operation (remove the override), not merely a pair of
        // values equal to today's defaults. Keep reset intent when a row exists.
        const equal = values === null ? !stored : features.mode === "cluster"
            ? values.enabled === (flag.cluster?.enabled ?? flag.defaultEnabled)
                && values.allowUserOverride === (flag.cluster?.allowUserOverride ?? flag.defaultAllowUserOverride)
            : Boolean(stored) && values.enabled === stored.enabled;
        const drafts = { ...features.drafts };
        if (equal && !existing?.uncertain && !existing?.needsReview) delete drafts[key];
        else drafts[key] = { featureKey, mode: features.mode, userId: features.userId,
            values: values === null ? null : { ...values }, expectedRevision: existing?.expectedRevision ?? flag.revision,
            ...(existing?.uncertain ? { uncertain: true } : {}), ...(existing?.needsReview ? { needsReview: true } : {}) };
        this.dispatch({ type: "admin/features", patch: { drafts, error: null, notice: null } });
    }

    async discardFeatureDraft(featureKey) {
        if (this.getState().admin.features.saving) return;
        const draft = this.getFeatureDraft(featureKey);
        const context = this._featureContext();
        // A lost response may hide a committed save. Reconcile it before
        // discarding so the old cached value cannot look authoritative.
        if (draft?.uncertain && !await this.refreshFeatureFlags()) return;
        if (context !== this._featureContext() || this.getFeatureDraft(featureKey) !== draft) return;
        if (draft?.uncertain) {
            const revision = this.getState().admin.features.data?.flags?.find(flag => flag.featureKey === featureKey)?.revision;
            // A GET at the old revision cannot rule out the timed-out write
            // committing later. A newer revision fences its compare-and-set.
            if (!revision || BigInt(revision) <= BigInt(draft.expectedRevision)) {
                this.dispatch({ type: "admin/features", patch: { error: "The earlier save is still unconfirmed. Retry Save or refresh before discarding changes." } });
                return;
            }
        }
        const drafts = { ...this.getState().admin.features.drafts };
        delete drafts[this._featureDraftKey(featureKey)];
        this.dispatch({ type: "admin/features", patch: { drafts, error: null, notice: null } });
    }

    reviewFeatureDraft(featureKey) {
        const features = this.getState().admin.features;
        if (features.saving || features.loading || features.mode !== "mine" && !this._featureIsAdmin()) return;
        const key = this._featureDraftKey(featureKey);
        const draft = features.drafts?.[key];
        const flag = features.data?.flags?.find(item => item.featureKey === featureKey);
        if (!draft || !flag?.supported || draft.needsReview && draft.expectedRevision === flag.revision) return;
        this.dispatch({ type: "admin/features", patch: { drafts: { ...features.drafts,
            [key]: { ...draft, expectedRevision: flag.revision, needsReview: false, uncertain: false } }, error: null, notice: "Latest saved setting reviewed. Your changes are still unsaved." } });
    }

    async saveFeatureDraft(featureKey) {
        const draft = this.getFeatureDraft(featureKey);
        if (!draft) return;
        const flag = this.getState().admin.features.data?.flags?.find(item => item.featureKey === featureKey);
        if (draft.needsReview || draft.expectedRevision !== flag?.revision) {
            this.dispatch({ type: "admin/features", patch: { error: "Settings changed elsewhere. Review the latest saved setting before saving your changes." } });
            return;
        }
        await this.saveFeatureFlag(featureKey, draft.values, { draft });
    }

    async searchFeatureUsers(query = "") {
        if (!this._featureIsAdmin()) return;
        const serial = this._featureUserSerial = (this._featureUserSerial || 0) + 1;
        const context = this._featureContext();
        this.dispatch({ type: "admin/features", patch: { userQuery: String(query), usersLoading: true, metadataError: null } });
        const current = () => this._featureUserSerial === serial && this._featureContext() === context;
        try {
            const users = await this._featureRequest(() => this.transport.listFeatureFlagUsers(String(query)));
            if (current()) {
                const features = this.getState().admin.features;
                const selected = features.users?.find(user => user.userId === features.userId);
                const selectedUserOutsideResults = Boolean(selected && !users.some(user => user.userId === selected.userId));
                // Searching must not remove the identity/option of the user
                // whose saved policy and draft remain active below the picker.
                this.dispatch({ type: "admin/features", patch: {
                    users: selectedUserOutsideResults ? [selected, ...users] : users,
                    selectedUserOutsideResults, usersLoading: false,
                } });
            }
        } catch (error) {
            if (current()) this.dispatch({ type: "admin/features", patch: { usersLoading: false,
                metadataError: `User directory: ${error?.message || error}` } });
        }
    }

    async refreshFeatureFlags({ background = false } = {}) {
        const serial = (this._featureRefreshSerial ?? 0) + 1;
        this._featureRefreshSerial = serial;
        const features = this.getState().admin?.features || { mode: "mine" };
        if (features.mode !== "mine" && !this._featureIsAdmin()) return;
        const context = this._featureContext();
        const current = () => this._featureRefreshSerial === serial && this._featureContext() === context;
        // The viewer's own view also answers the steering decision: one shared generation.
        const steeringRead = features.mode === "mine" ? this._nextSteeringRead() : null;
        this.dispatch({ type: "admin/features", patch: { loading: true, ...(background ? {} : { error: null }) } });
        // Directory/adoption are independent diagnostics: neither may block policy.
        if (!background && this._featureIsAdmin()) {
            void this.searchFeatureUsers(features.userQuery || "");
            void this.refreshWorkerRegistryIfStale();
        }
        try {
            const data = await this._featureRequest(() => features.mode === "cluster" ? this.transport.getClusterFeatureFlags()
                : features.mode === "users" ? features.userId ? this.transport.getUserFeatureFlags(features.userId) : null
                    : this.transport.getMyFeatureFlags());
            if (!current()) return false;
            this.dispatch({ type: "admin/features", patch: { data, loading: false, fetchedAt: Date.now() } });
            if (steeringRead !== null && steeringRead === this._steeringFeatureSerial) this._applySteeringFeatureView(data);
            return true;
        } catch (error) {
            if (current()) this.dispatch({ type: "admin/features", patch: { loading: false, fetchedAt: Date.now(), error: String(error?.message || error) } });
            return false;
        }
    }

    async saveFeatureFlag(featureKey, values, { draft } = {}) {
        const features = this.getState().admin?.features;
        if (!features || features.saving || features.loading || features.mode !== "mine" && !this._featureIsAdmin()) return;
        const definition = features.data?.flags?.find(flag => flag.featureKey === featureKey);
        // The server refuses any change to an always-on flag (FEATURE_ALWAYS_ON); do not send one.
        if (!definition?.supported || definition.alwaysOn === true || features.mode === "users" && !features.userId) return;
        const target = this._featureContext();
        const draftKey = this._featureDraftKey(featureKey);
        const expectedRevision = draft?.expectedRevision ?? definition.revision;
        const signature = JSON.stringify([target, featureKey, expectedRevision, values]);
        this._featureMutationRetries ??= new Map();
        const requestId = this._featureMutationRetries.get(signature) ?? randomUuid();
        this._featureMutationRetries.set(signature, requestId);
        const input = { featureKey, expectedRevision, requestId, ...(values || {}) };
        this.dispatch({ type: "admin/features", patch: { saving: true, error: null, notice: null } });
        try {
            const outcome = await this._featureRequest(() => {
                if (features.mode === "cluster") return this.transport[values ? "setClusterFeatureFlag" : "resetClusterFeatureFlag"](input);
                if (features.mode === "users") return this.transport[values ? "setUserFeatureFlag" : "unsetUserFeatureFlag"](features.userId, input);
                return this.transport[values ? "setMyFeatureFlag" : "unsetMyFeatureFlag"](input);
            });
            this._featureMutationRetries.delete(signature);
            if (this._featureContext() === target) {
                // The acknowledged mutation is authoritative even if the
                // following GET fails. Do not show the old value as saved.
                if (/^[1-9]\d*$/.test(String(outcome?.revision)) && Object.hasOwn(outcome, "setting")) {
                    const updated = { ...definition, revision: outcome.revision,
                        [features.mode === "cluster" ? "cluster" : "user"]: outcome.setting };
                    const allowUser = updated.cluster?.allowUserOverride ?? updated.defaultAllowUserOverride;
                    updated.effective = allowUser && updated.user ? updated.user.enabled
                        : updated.cluster?.enabled ?? updated.defaultEnabled;
                    updated.source = allowUser && updated.user ? "user" : updated.cluster ? "cluster" : "default";
                    updated.userOverrideIgnored = Boolean(updated.user && !allowUser);
                    const data = this.getState().admin.features.data;
                    // Only the saved row changes. Always-on rows (never saved
                    // here) keep the server's effective value and source.
                    const flags = data.flags.map(flag => flag.featureKey === featureKey ? updated : flag);
                    this.dispatch({ type: "admin/features", patch: { data: { ...data, flags } } });
                    // Known at once, also when the refresh below fails. A setting for others does not say it: ask again.
                    if (featureKey === TOOLS_SANDBOX_FEATURE) {
                        this._patchAdminSandboxes({ enabled: features.mode === "mine" ? updated.effective : null });
                    }
                }
                if (draft && this.getState().admin.features.drafts?.[draftKey] === draft) {
                    const drafts = { ...this.getState().admin.features.drafts };
                    delete drafts[draftKey];
                    this.dispatch({ type: "admin/features", patch: { drafts } });
                }
                if (featureKey === TOOLS_SANDBOX_FEATURE) void this.refreshAdminToolsSandboxes().catch(() => {});
                await this.refreshFeatureFlags();
                if (this._featureContext() === target) this.dispatch({ type: "admin/features", patch: { notice: "Setting saved." } });
            }
        } catch (error) {
            if (this._featureContext() === target) {
                if (draft && error?.code !== "FEATURE_ALWAYS_ON" && (error?.status === 409 || error?.code === "FEATURE_CONFLICT")) {
                    this._featureMutationRetries.delete(signature);
                    this.dispatch({ type: "admin/features", patch: { drafts: { ...this.getState().admin.features.drafts,
                        [draftKey]: { ...draft, needsReview: true } } } });
                    const refreshed = await this.refreshFeatureFlags({ background: true });
                    if (this._featureContext() === target) this.dispatch({ type: "admin/features", patch: {
                        error: refreshed ? "Settings changed elsewhere. Review the latest saved setting before saving your changes."
                            : "Settings changed elsewhere, but the latest setting could not be loaded. Refresh settings before reviewing and saving your changes." } });
                    return;
                }
                if (draft && !(error?.status >= 400 && error?.status < 500)) {
                    this.dispatch({ type: "admin/features", patch: { drafts: { ...this.getState().admin.features.drafts,
                        [draftKey]: { ...draft, uncertain: true } } } });
                }
                this.dispatch({ type: "admin/features", patch: { error: String(error?.message || error) } });
            }
        } finally { if (this._featureContext() === target) this.dispatch({ type: "admin/features", patch: { saving: false } }); }
    }

    /** Node Map: select a node (toggles off when re-selected). Scopes Activity. */
    selectNodeMapNode(label) {
        this.dispatch({ type: "ui/nodeMapSelect", label: label ? String(label) : null });
    }

    /** Reload the worker registry (Admin → Workers). Admin-gated server-side. */
    async refreshAdminWorkers() {
        if (typeof this.transport.listWorkers !== "function") {
            this.dispatch({ type: "admin/workers/loadFailed", error: "The worker registry is not available on this deployment." });
            return;
        }
        this.dispatch({ type: "admin/workers/loading" });
        try {
            // Bounded on purpose: a request that neither resolves nor rejects
            // (wedged token refresh, dead socket) left the Node Map in a
            // permanent "not fetched yet" limbo. Ten seconds is an answer.
            const list = await Promise.race([
                Promise.resolve().then(() => this.transport.listWorkers()),
                new Promise((_, reject) => {
                    const t = setTimeout(() => reject(new Error("request timed out after 10s (connection or auth renewal wedged — try a hard refresh)")), 10_000);
                    if (typeof t?.unref === "function") t.unref();
                }),
            ]);
            console.info(`[PilotSwarmUi] worker registry: ${Array.isArray(list) ? list.length : 0} row(s)`);
            this.dispatch({ type: "admin/workers/loaded", list });
        } catch (error) {
            // Loud on purpose: the Node Map silently degrading to
            // activity-derived nodes hid a real fetch failure in prod.
            console.warn(`[PilotSwarmUi] worker-registry fetch failed: ${error?.message || error}`);
            this.dispatch({ type: "admin/workers/loadFailed", error: error?.message || String(error) });
        }
    }

    /** Reload the package list + sources (+ fleet state when permitted). */
    async refreshAdminAgentPackages() {
        if (typeof this.transport.listAgentPackages !== "function") {
            this.dispatch({ type: "admin/packages/loadFailed", error: "Packages are not available on this deployment." });
            return;
        }
        this.dispatch({ type: "admin/packages/loading" });
        try {
            const [list, workerState] = await Promise.all([
                this.transport.listAgentPackages(),
                typeof this.transport.listAgentWorkerState === "function"
                    ? this.transport.listAgentWorkerState().catch(() => [])
                    : [],
            ]);
            this.dispatch({ type: "admin/packages/loaded", list, workerState });
        } catch (error) {
            this.dispatch({ type: "admin/packages/loadFailed", error: error?.message || String(error) });
        }
    }

    /**
     * Select a package: loads its detail and workspace tree.
     *
     * `selector` = { scope, owner? } from the clicked ROW. One name can be
     * two packages at once (scope shadowing: a shared copy plus a user
     * copy), and without the selector every read here resolved "own copy
     * first" — both rows showed the same history, and actions could land on
     * the copy the user was not looking at.
     */
    async selectAdminPackage(name, selector = null) {
        this.dispatch({ type: "admin/packages/select", name, selector });
        if (!name) return;
        // Selection token minted by the reducer just now; every response from
        // this selection carries it so a slow response for another COPY of
        // the same name (scope shadowing) can never land on this one.
        const seq = this.getState().admin?.packages?.selectionSeq ?? 0;
        await Promise.all([
            (async () => {
                try {
                    const detail = await this.transport.getAgentPackage(name, selector);
                    if (!detail) throw new Error(`package "${name}" not found`);
                    this.dispatch({ type: "admin/packages/detail/loaded", name, seq, detail });
                } catch (error) {
                    this.dispatch({ type: "admin/packages/detail/loadFailed", name, seq, error: error?.message || String(error) });
                }
            })(),
            (async () => {
                try {
                    const tree = await this.transport.getAgentPackageTree(name, null, selector);
                    // A slower tree for a PREVIOUS selection must not clobber
                    // the current package's workspace (stale-response race).
                    if ((this.getState().admin?.packages?.selectionSeq ?? 0) !== seq) return;
                    this.dispatch({ type: "admin/packages/tree/loaded", name, seq, tree });
                    // The package's own CHANGELOG, when it ships one. Loaded
                    // alongside the tree rather than on demand because it is
                    // the first thing a reviewer wants: what changed, why, and
                    // whether an agent or a human authored it.
                    const hasChangelog = tree?.files?.some((f) => f.path === "CHANGELOG.md");
                    if (hasChangelog && typeof this.transport.getAgentPackageFile === "function") {
                        void (async () => {
                            try {
                                const file = await this.transport.getAgentPackageFile(name, null, "CHANGELOG.md", selector);
                                if ((this.getState().admin?.packages?.selectionSeq ?? 0) !== seq) return;
                                this.dispatch({
                                    type: "admin/packages/changelog/loaded",
                                    name,
                                    seq,
                                    content: typeof file === "string" ? file : (file?.content ?? file?.text ?? ""),
                                });
                            } catch {
                                // A missing/unreadable changelog is not an error
                                // worth interrupting package browsing for.
                            }
                        })();
                    } else {
                        this.dispatch({ type: "admin/packages/changelog/loaded", name, seq, content: null });
                    }
                    // Default preview: plugin.json (always present in a valid package).
                    const first = tree?.files?.find((f) => f.path === "plugin.json") ?? tree?.files?.[0];
                    if (first) void this.selectAdminPackageFile(first.path);
                } catch (error) {
                    this.dispatch({ type: "admin/packages/tree/loadFailed", name, seq, error: error?.message || String(error) });
                }
            })(),
        ]);
    }

    /** host keyboard selection: move through the settings-tree package rows. */
    async stepAdminPackageSelection(delta) {
        const pkgs = this.getState().admin?.packages;
        if (!pkgs?.list?.length) return;
        // Same shared→user projection the settings tree renders, so j/k walks
        // the list in VISUAL order regardless of transport ordering. Rows are
        // COPIES, not names: a shadowed name appears once per scope.
        const rows = [
            ...pkgs.list.filter((p) => p.scope === "shared"),
            ...pkgs.list.filter((p) => p.scope !== "shared"),
        ];
        const keyOf = (row) => `${row.name}\u0001${row.scope ?? ""}\u0001${row.owner?.subject ?? ""}`;
        const selectedKey = pkgs.selectedName
            ? `${pkgs.selectedName}\u0001${pkgs.selectedSelector?.scope ?? ""}\u0001${pkgs.selectedSelector?.owner?.subject ?? ""}`
            : null;
        let index = rows.findIndex((row) => keyOf(row) === selectedKey);
        if (index < 0) index = rows.findIndex((row) => row.name === pkgs.selectedName);
        const next = rows[Math.min(rows.length - 1, Math.max(0, (index < 0 ? (delta > 0 ? -1 : 0) : index) + delta))];
        if (next && (next.name !== pkgs.selectedName || keyOf(next) !== selectedKey)) {
            await this.selectAdminPackage(next.name, packageRowSelector(next));
        }
    }

    toggleAdminPackageDir(dir) {
        this.dispatch({ type: "admin/packages/toggleDir", dir });
    }

    async selectAdminPackageFile(filePath) {
        const pkgs = this.getState().admin?.packages;
        const name = pkgs?.selectedName;
        if (!name || !filePath) return;
        // Tag the preview with the current selection token so a slow file for
        // one copy can't render under another copy of the same name (their
        // file paths are identical — both ship plugin.json).
        const seq = pkgs?.selectionSeq ?? 0;
        const selector = pkgs?.selectedSelector ?? null;
        this.dispatch({ type: "admin/packages/file/loading", path: filePath });
        try {
            const file = await this.transport.getAgentPackageFile(name, null, filePath, selector);
            this.dispatch({ type: "admin/packages/file/loaded", seq, file });
        } catch (error) {
            this.dispatch({ type: "admin/packages/file/loadFailed", seq, path: filePath, error: error?.message || String(error) });
        }
    }

    /**
     * One entry point for package mutations so pending/error state stays
     * uniform: kind = promote | demote | pin | enable | disable | delete.
     * (No "sync": packages are imported client-side and published as
     * artifacts — re-import from the link to update.)
     */
    async runAdminPackageAction(kind, arg = null) {
        const pkgs = this.getState().admin?.packages;
        const name = pkgs?.selectedName;
        const selector = pkgs?.selectedSelector ?? null;
        if (!name) return;
        this.dispatch({ type: "admin/packages/action/pending", action: kind });
        try {
            switch (kind) {
                case "promote":
                    await this.transport.setAgentPackageScope(name, "shared", selector);
                    break;
                case "demote":
                    await this.transport.setAgentPackageScope(name, "user", selector);
                    break;
                // Publish the selected copy's version (arg, default active)
                // into the same-named package in the OTHER scope. THE update
                // path when the shared name already exists — promote can only
                // move a row to an unused name.
                case "republish":
                    await this.transport.republishAgentPackageVersion(
                        name, arg, selector?.scope === "shared" ? "user" : "shared",
                        selector,
                    );
                    break;
                case "pin":
                    await this.transport.pinAgentPackageVersion(name, arg, selector);
                    break;
                case "enable":
                case "disable":
                    await this.transport.setAgentPackageEnabled(name, kind === "enable", selector);
                    break;
                case "delete":
                    await this.transport.deleteAgentPackage(name, selector);
                    break;
                // Editors live on the shared copy only — no selector.
                case "grantEditor":
                    await this.transport.grantAgentPackageEditor(name, arg);
                    break;
                case "revokeEditor":
                    await this.transport.revokeAgentPackageEditor(name, arg);
                    break;
                default:
                    throw new Error(`unknown package action: ${kind}`);
            }
            this.dispatch({ type: "admin/packages/action/done" });
            await this.refreshAdminAgentPackages();
            // Re-select the copy that still exists. promote/demote MOVE the row
            // to the other scope, so the pre-action selector now points at a
            // copy that is gone — re-selecting it would error the pane with
            // "package not found". Every other action leaves the copy in place.
            if (kind !== "delete") {
                const nextSelector = kind === "promote"
                    ? { scope: "shared", ...(selector?.owner ? { owner: selector.owner } : {}) }
                    : kind === "demote"
                        ? { scope: "user", ...(selector?.owner ? { owner: selector.owner } : {}) }
                        : selector;
                await this.selectAdminPackage(name, nextSelector);
            }
        } catch (error) {
            this.dispatch({ type: "admin/packages/action/failed", error: error?.message || String(error) });
        }
    }

    /** Surface an add-dialog problem (used by the web layer's read phase). */
    failAdminAddPackage(message) {
        this.dispatch({ type: "admin/packages/addDialog/failed", error: message });
    }

    /** Publish an uploaded folder ([{path, contentBase64}]) as a package. */
    async submitAdminUploadPackage(files, scope) {
        const dialog = this.getState().admin?.packages?.addDialog;
        if (!dialog?.open || dialog.submitting) return;
        if (typeof this.transport.uploadAgentPackage !== "function") {
            this.dispatch({ type: "admin/packages/addDialog/failed", error: "Folder upload is not available on this deployment." });
            return;
        }
        this.dispatch({ type: "admin/packages/addDialog/submitting" });
        try {
            const outcome = await this.transport.uploadAgentPackage(files, scope === "shared" ? "shared" : "user");
            this.dispatch({ type: "admin/packages/addDialog/close" });
            await this.refreshAdminAgentPackages();
            if (outcome?.name) await this.selectAdminPackage(outcome.name);
        } catch (error) {
            const validation = Array.isArray(error?.validation?.errors)
                ? `\n${error.validation.errors.map((e) => `[${e.code}] ${e.message}`).join("\n")}`
                : "";
            this.dispatch({ type: "admin/packages/addDialog/failed", error: `${error?.message || error}${validation}` });
        }
    }

    openAdminAddPackage() {
        this.dispatch({ type: "admin/packages/addDialog/open" });
    }

    /**
     * Publish a new version of an existing package. Same dialog, same import
     * path — the only difference is that the destination is already chosen, so
     * the scope is inherited and the manifest name is checked on submit.
     */
    openAdminUpdatePackage(name, scope = "user") {
        const packageName = String(name || "").trim();
        if (!packageName) return;
        this.dispatch({ type: "admin/packages/addDialog/open", updateName: packageName, scope });
    }

    closeAdminAddPackage() {
        this.dispatch({ type: "admin/packages/addDialog/close" });
    }

    setAdminAddPackageField(field, value) {
        this.dispatch({ type: "admin/packages/addDialog/setField", field, value });
    }

    /**
     * Import a package from a pasted repo link — IN THIS BROWSER, as the
     * signed-in user — and publish it through the standard upload path.
     * Nothing about the repo is stored server-side: no source row, no token.
     * A pasted PAT is used for this import only and never leaves the tab.
     */
    async submitAdminAddPackage() {
        const dialog = this.getState().admin?.packages?.addDialog;
        if (!dialog?.open || dialog.submitting) return;
        if (typeof this.transport.uploadAgentPackage !== "function") {
            this.dispatch({ type: "admin/packages/addDialog/failed", error: "Package upload is not available on this deployment." });
            return;
        }
        const link = String(dialog.repoUrl || "").trim();
        const parsed = parseAgentSourceLink(link);
        if (parsed.error) {
            this.dispatch({ type: "admin/packages/addDialog/failed", error: parsed.error });
            return;
        }
        this.dispatch({ type: "admin/packages/addDialog/submitting" });
        try {
            const pat = String(dialog.authToken || "").trim();
            let token = pat || null;
            let tokenKind = "pat";
            if (!token && parsed.kind === "ado") {
                // No PAT: read the repo with the viewer's own Entra token.
                this.dispatch({ type: "admin/packages/addDialog/progress", message: "getting an Azure DevOps token for your account…" });
                token = typeof this.transport.getRepoAccessToken === "function"
                    ? await this.transport.getRepoAccessToken("ado")
                    : null;
                tokenKind = "bearer";
            }
            // On demand: the portal's startup bundle does not need the importer.
            const { importPackageFilesFromLink, readImportedPackageName } = await import("./repo-import.js");
            const { files } = await importPackageFilesFromLink(link, {
                token,
                tokenKind,
                onProgress: (message) => this.dispatch({ type: "admin/packages/addDialog/progress", message }),
            });
            // Updating names its target up front, and a package's identity is
            // its manifest name — so a folder that builds a DIFFERENT package
            // would quietly create a second one instead of updating this. Say
            // so rather than publishing the surprise.
            if (dialog.updateName) {
                const manifestName = readImportedPackageName(files);
                if (manifestName && manifestName !== dialog.updateName) {
                    this.dispatch({
                        type: "admin/packages/addDialog/failed",
                        error: `That folder builds "${manifestName}", not "${dialog.updateName}". `
                            + "Use Add package to publish it as its own package.",
                    });
                    return;
                }
            }
            this.dispatch({ type: "admin/packages/addDialog/progress", message: `publishing ${files.length} file(s)…` });
            const outcome = await this.transport.uploadAgentPackage(files, dialog.scope === "shared" ? "shared" : "user");
            this.dispatch({ type: "admin/packages/addDialog/close" });
            await this.refreshAdminAgentPackages();
            if (outcome?.name) await this.selectAdminPackage(outcome.name);
        } catch (error) {
            const validation = Array.isArray(error?.validation?.errors)
                ? `\n${error.validation.errors.map((issue) => `[${issue.code}] ${issue.message}`).join("\n")}`
                : "";
            this.dispatch({ type: "admin/packages/addDialog/failed", error: `${error?.message || error}${validation}` });
        }
    }

    beginAdminEditGhcpKey() {
        this.dispatch({ type: "admin/ghcpKey/beginEdit", draft: "" });
    }

    setAdminGhcpKeyDraft(draft, cursorIndex = String(draft || "").length) {
        this.dispatch({ type: "admin/ghcpKey/setDraft", draft, cursorIndex });
    }

    insertAdminGhcpKeyText(text) {
        const ghcp = this.getState().admin?.ghcpKey;
        if (!ghcp?.editing) return;
        // GitHub Copilot keys are single-line opaque tokens — strip
        // newlines so accidental paste of a multi-line clipboard still
        // produces a usable key.
        const sanitized = String(text || "").replace(/\r?\n/g, "");
        const next = insertPromptTextAtCursor(ghcp.draft || "", ghcp.cursorIndex || 0, sanitized);
        this.setAdminGhcpKeyDraft(next.prompt, next.cursor);
    }

    deleteAdminGhcpKeyChar() {
        const ghcp = this.getState().admin?.ghcpKey;
        if (!ghcp?.editing) return;
        const next = deletePromptCharBackward(ghcp.draft || "", ghcp.cursorIndex || 0);
        this.setAdminGhcpKeyDraft(next.prompt, next.cursor);
    }

    moveAdminGhcpKeyCursor(delta) {
        const ghcp = this.getState().admin?.ghcpKey;
        if (!ghcp?.editing) return;
        const draft = ghcp.draft || "";
        this.setAdminGhcpKeyDraft(draft, clampPromptCursor(draft, (ghcp.cursorIndex || 0) + delta));
    }

    moveAdminGhcpKeyCursorToBoundary(kind) {
        const ghcp = this.getState().admin?.ghcpKey;
        if (!ghcp?.editing) return;
        const draft = ghcp.draft || "";
        this.setAdminGhcpKeyDraft(draft, kind === "start" ? 0 : draft.length);
    }

    cancelAdminEditGhcpKey() {
        this.dispatch({ type: "admin/ghcpKey/cancelEdit" });
    }

    /**
     * Save the current draft as the per-user GitHub Copilot key. Empty
     * or whitespace-only drafts are rejected so users cannot
     * accidentally clear their key by hitting Enter on a blank field —
     * use `clearAdminGhcpKey()` for that.
     */
    async saveAdminGhcpKey() {
        const storeAsSystem = Boolean(this.getState().admin.ghcpKey.storeAsSystem);
        const setter = storeAsSystem ? "setSystemGitHubCopilotKey" : "setCurrentUserGitHubCopilotKey";
        if (typeof this.transport[setter] !== "function") {
            this.dispatch({ type: "admin/ghcpKey/saveFailed", error: storeAsSystem
                ? "This deployment does not support System keys yet."
                : "Admin Console is not available on this transport." });
            return;
        }
        const draft = String(this.getState().admin.ghcpKey.draft || "").trim();
        if (draft.length === 0) {
            this.dispatch({ type: "admin/ghcpKey/saveFailed", error: "Enter a key, or use Clear to remove the override." });
            return;
        }
        this.dispatch({ type: "admin/ghcpKey/saving" });
        try {
            if (storeAsSystem) {
                const status = await this.transport.setSystemGitHubCopilotKey({ key: draft });
                this.dispatch({ type: "admin/systemGhcpKey/saved", status });
            } else {
                const profile = await this.transport.setCurrentUserGitHubCopilotKey({ key: draft });
                this.dispatch({ type: "admin/ghcpKey/saved", profile });
            }
        } catch (error) {
            this.dispatch({ type: "admin/ghcpKey/saveFailed", error: error?.message || String(error) });
        }
    }

    /**
     * Clear the per-user GitHub Copilot key, reverting the user to the
     * worker's env-supplied default token.
     */
    async clearAdminGhcpKey() {
        const storeAsSystem = Boolean(this.getState().admin.ghcpKey.storeAsSystem);
        const setter = storeAsSystem ? "setSystemGitHubCopilotKey" : "setCurrentUserGitHubCopilotKey";
        if (typeof this.transport[setter] !== "function") {
            this.dispatch({ type: "admin/ghcpKey/saveFailed", error: storeAsSystem
                ? "This deployment does not support System keys yet."
                : "Admin Console is not available on this transport." });
            return;
        }
        this.dispatch({ type: "admin/ghcpKey/saving" });
        try {
            if (storeAsSystem) {
                const status = await this.transport.setSystemGitHubCopilotKey({ key: null });
                this.dispatch({ type: "admin/systemGhcpKey/saved", status });
            } else {
                const profile = await this.transport.setCurrentUserGitHubCopilotKey({ key: null });
                this.dispatch({ type: "admin/ghcpKey/saved", profile });
            }
        } catch (error) {
            this.dispatch({ type: "admin/ghcpKey/saveFailed", error: error?.message || String(error) });
        }
    }

    // ─── Providers & Budgets (the coin button) ─────────────────
    //
    // docs/proposals/providers-and-budgets-meters.md is the build spec: one
    // table over one read, plus the day-by-day chart under the row someone
    // selected. Nothing here asks whether the viewer may do a thing. Every
    // call carries the signed-in person down to the `cms_provider_*`
    // procedures, the DATABASE refuses what they may not do, and it writes the
    // refusal in words meant for them — which are passed straight through,
    // because they name the remedy and nothing this file could invent would.

    /**
     * Open the surface and load it.
     *
     * `provider` lets one call land on the provider that stopped something —
     * the paused line's link, where the sentence is above the table and the
     * row it names is in it.
     */
    async openBudget({ provider = undefined } = {}) {
        // One MODE at a time: Workspace, Budget or the Admin Console. The two
        // flags used to be independent, so Budget could open behind an open
        // Admin Console and the toolbar showed both as active.
        if (this.getState().admin?.visible) this.closeAdminConsole();
        this.dispatch({
            type: "ui/budgetOpen",
            open: true,
            ...(provider === undefined ? {} : { provider }),
        });
        await this.loadProviderTable();
        // A provider opened AT a name shows that name's chart straight away.
        const opened = this.getState().budget || {};
        if (opened.selectedProvider) {
            await Promise.all([
                this.loadProviderSeries(opened.selectedProvider, opened.selectedScope || "*"),
                this.loadProviderSystemUsage(opened.selectedProvider, opened.selectedScope || "*"),
            ]);
        }
    }

    /** Close the surface and return to the standard workspace. */
    closeBudget() {
        this.dispatch({ type: "ui/budgetOpen", open: false });
    }

    /** Which tab of the Budget screen: "providers" or "summary". */
    setBudgetTab(tab) {
        this.dispatch({ type: "budget/tab", tab });
        if (tab === "summary") this.loadUsageSummary().catch(() => {});
        if (tab === "agents") this.loadUsageAgents().catch(() => {});
    }

    /**
     * Change the Cluster summary's window or provider filter and re-read.
     * `providers` is the exact list to ask for (empty = all); `preset` is
     * what the picker shows ("all" | "shared" | "users" | "custom").
     */
    async setUsageSummaryFilter({ days, providers, preset } = {}) {
        this.dispatch({ type: "budget/summary/filter", days, providers, preset });
        // One filter drives both ledger views; refresh whichever have data.
        const jobs = [this.loadUsageSummary()];
        if (this.getState().budget?.agents?.data || this.getState().budget?.tab === "agents") jobs.push(this.loadUsageAgents());
        await Promise.all(jobs);
    }

    /** Read the per-agent pivot for the current summary filter. */
    async loadUsageAgents() {
        if (typeof this.transport.getProviderUsageAgents !== "function") {
            this.dispatch({ type: "budget/agents/failed", error: "The agent pivot is not available on this transport." });
            return;
        }
        const filter = this.getState().budget?.summary || {};
        this.dispatch({ type: "budget/agents/loading" });
        try {
            const data = await this.transport.getProviderUsageAgents({
                days: filter.days || 14,
                ...(Array.isArray(filter.providers) && filter.providers.length ? { providers: filter.providers } : {}),
            });
            this.dispatch({ type: "budget/agents/loaded", data, fetchedAt: Date.now() });
        } catch (error) {
            this.dispatch({ type: "budget/agents/failed", error: budgetRefusalMessage(error) });
        }
    }

    /**
     * Read the Cluster summary for the current filter. One request; the
     * database builds the windows, the series and the model pivot over the
     * same rows, so the three can never disagree.
     */
    async loadUsageSummary() {
        if (typeof this.transport.getProviderUsageSummary !== "function") {
            this.dispatch({ type: "budget/summary/failed", error: "The cluster summary is not available on this transport." });
            return;
        }
        const filter = this.getState().budget?.summary || {};
        this.dispatch({ type: "budget/summary/loading" });
        try {
            const data = await this.transport.getProviderUsageSummary({
                days: filter.days || 14,
                ...(Array.isArray(filter.providers) && filter.providers.length ? { providers: filter.providers } : {}),
            });
            this.dispatch({ type: "budget/summary/loaded", data, fetchedAt: Date.now() });
        } catch (error) {
            this.dispatch({ type: "budget/summary/failed", error: budgetRefusalMessage(error) });
        }
    }

    /**
     * The "show overall usage" tick.
     *
     * Both pairs of numbers are already in the grid, so this changes what the
     * cells print and costs no request. Omit `overall` to flip it.
     */
    setBudgetOverall(overall) {
        const before = this.getState().budget?.overall === true;
        this.dispatch({ type: "budget/overall", ...(typeof overall === "boolean" ? { overall } : {}) });
        const budget = this.getState().budget || {};
        // The cells already hold both pairs, so the TABLE costs no request.
        // The chart does: its bars are one scope or the other, and leaving
        // the old ones up relabels one person's spend as everyone's.
        if (budget.overall === before || !budget.selectedProvider) return undefined;
        return this.loadProviderSeries(budget.selectedProvider, budget.selectedScope || "*");
    }

    async setBudgetRangeDays(days) {
        const rangeDays = Number(days);
        if (!BUDGET_SERIES_RANGES.includes(rangeDays)) return;
        const before = this.getState().budget?.rangeDays ?? BUDGET_SERIES_DAYS;
        this.dispatch({ type: "budget/rangeDays", rangeDays });
        const budget = this.getState().budget || {};
        if (rangeDays === before || !budget.selectedProvider) return;
        await Promise.all([
            this.loadProviderSeries(budget.selectedProvider, budget.selectedScope || "*"),
            this.loadProviderSystemUsage(budget.selectedProvider, budget.selectedScope || "*"),
        ]);
    }

    /**
     * Select a row: a provider, or one of its per-model limits.
     *
     * `scope` is '*' for the provider itself, or a qualified model reference
     * for a model row — and the chart follows it, so standing on a model row
     * shows that model's days rather than the whole provider's. Selecting the
     * row you are already on clears it: a provider collapses, a model row
     * falls back to the provider above it.
     *
     * The model rows are already in state — expanding shows rows the table
     * has. Only the chart is a read.
     */
    async selectBudgetProvider(provider, scope = "*") {
        this.dispatch({ type: "budget/selectProvider", provider, scope });
        const budget = this.getState().budget || {};
        if (!budget.selectedProvider) return;
        await Promise.all([
            this.loadProviderSeries(budget.selectedProvider, budget.selectedScope || "*"),
            this.loadProviderSystemUsage(budget.selectedProvider, budget.selectedScope || "*"),
        ]);
    }

    /**
     * The table: every provider in the viewer's namespace with its used and
     * quota figures for all three periods, plus what is waiting.
     *
     * Two reads, not five. The grid is one call by design — the numbers in a
     * row and the numbers in the row under it come from the same statement, so
     * they cannot be a refresh apart. The paused list is separate because it
     * also feeds the session rows, which say why a session stopped whether or
     * not this surface is open.
     *
     * A read that FAILS is recorded as a failure, never as empty data. The two
     * look identical on screen if you let them — "this provider has no limits"
     * and "we could not find out what its limits are" — and only one of them
     * is safe to act on. Whatever was already on screen stays there
     * underneath, marked old, rather than being blanked.
     */
    async loadProviderTable() {
        if (!this._budgetReadable()) return;
        this.dispatch({ type: "budget/loading" });
        const [grid, paused] = await Promise.all([
            this._readBudgetPart(() => this.transport.getProviderUsageGrid()),
            this._readBudgetPart(() => this.transport.listPausedSessions()),
        ]);
        this._settleBudgetRead([
            ["grid", "the provider table", grid, (v) => v?.rows || []],
            ["paused", "the paused sessions", paused, (v) => v?.sessions || []],
        ]);
    }

    /**
     * The day-by-day chart under one provider.
     *
     * Kept apart from the table's read so a failed chart never blanks the
     * numbers above it, and so selecting a row does not re-read every
     * provider's meters.
     */
    /**
     * Re-read the table AND the chart under it.
     *
     * They are two requests, and re-reading only the first left the chart
     * saying "No token usage" beside a row reporting usage — which is the
     * no-data-versus-not-looked-again confusion this screen exists to
     * prevent. Both the Refresh button and the background poll come here.
     */
    async refreshProviderTable() {
        await this.loadProviderTable();
        const budget = this.getState().budget || {};
        if (budget.selectedProvider) {
            await Promise.all([
                this.loadProviderSeries(budget.selectedProvider, budget.selectedScope || "*"),
                this.loadProviderSystemUsage(budget.selectedProvider, budget.selectedScope || "*"),
            ]);
        }
    }

    async loadProviderSeries(provider, scope = "*") {
        const name = String(provider ?? "").trim();
        if (!name || typeof this.transport.getProviderUsage !== "function") return;
        // '*' means the whole provider. Anything else is one model, and the
        // report is filtered to it — the same filter the model row's own
        // numbers came from, so the chart and the row agree.
        const model = scope && scope !== "*" ? scope : null;
        // The chart must be drawn from the SAME slice of spend as the row
        // above it, or the two contradict each other under one heading. Two
        // filters do that, and both were missing:
        //
        //   chargeClass "user" — the meters a cell reads are never moved for
        //   system spend, so a chart that summed every class drew a provider
        //   as over its limit while the cell said 15%.
        //
        //   mine — with the tick off a cell holds YOUR spend against YOUR
        //   share, so an unfiltered chart put the whole fleet's bars under a
        //   heading that said "your usage", above a line that was your
        //   personal share of the limit.
        const overall = this.getState().budget?.overall === true;
        const rangeDays = this.getState().budget?.rangeDays ?? BUDGET_SERIES_DAYS;
        this.dispatch({ type: "budget/series/loading", provider: name, scope, rangeDays });
        try {
            const report = await this.transport.getProviderUsage({
            days: rangeDays,
                provider: name,
                ...(model ? { model } : {}),
                chargeClass: "user",
                ...(overall ? {} : { mine: true }),
                dimension: "provider",
            });
            this.dispatch({
                type: "budget/series/loaded",
                provider: name,
                scope,
                rangeDays,
                days: Array.isArray(report?.daily) ? report.daily : [],
            });
        } catch (error) {
            this.dispatch({
                type: "budget/series/failed",
                provider: name, scope, rangeDays, error: budgetRefusalMessage(error),
            });
        }
    }

    /** Admin-only machinery spend, kept separate from user limits. */
    async loadProviderSystemUsage(provider, scope = "*") {
        const role = this.getState().auth?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous"
            || this.getState().admin?.profile?.isAdmin === true;
        const name = String(provider ?? "").trim();
        if (!isAdmin || !name || typeof this.transport.getProviderUsage !== "function") return;
        const model = scope && scope !== "*" ? scope : null;
        const rangeDays = this.getState().budget?.rangeDays ?? BUDGET_SERIES_DAYS;
        this.dispatch({ type: "budget/systemUsage/loading", provider: name, scope, rangeDays });
        try {
            const report = await this.transport.getProviderUsage({
            days: rangeDays,
                provider: name,
                ...(model ? { model } : {}),
                chargeClass: "system",
                dimension: "model",
                limit: 100,
            });
            this.dispatch({ type: "budget/systemUsage/loaded", provider: name, scope, rangeDays, report });
        } catch (error) {
            this.dispatch({
                type: "budget/systemUsage/failed",
                provider: name, scope, rangeDays, error: budgetRefusalMessage(error),
            });
        }
    }

    /**
     * Why the waiting sessions are waiting, for the session list.
     *
     * The catalog row carries a status of "waiting" and nothing else; the
     * reason is published by `listPausedSessions`, and the session list joins
     * the two (see budgetPauseForSession). So take them while a wait is on
     * screen — once a minute, and never while the Budget surface is open,
     * which runs its own refresh on the same cadence.
     *
     * A failure is no news: the reasons already on screen stay as they are.
     */
    async refreshBudgetPausesIfStale(sessions) {
        if (typeof this.transport.listPausedSessions !== "function") return;
        const state = this.getState();
        if (state.ui?.budgetOpen) return;
        // A scheduled session is "waiting" on its own clock, not on a budget,
        // and on a busy fleet those are most of the waits. Skipping them keeps
        // this from becoming a permanent background poll on a portal where
        // nothing is actually stopped.
        const waiting = (Array.isArray(sessions) ? sessions : [])
            .some((row) => row && !row.isGroup && row.status === "waiting" && row.cronActive !== true);
        // Nothing is waiting, and there is nothing on screen left to clear.
        if (!waiting && (state.budget?.paused || []).length === 0) return;
        const now = Date.now();
        if (now - (this.budgetPauseReadAt || 0) < 60_000) return;
        this.budgetPauseReadAt = now;
        await this.refreshPausedSessions({ quiet: true }).catch(() => {});
    }

    /**
     * The paused list alone. One call, because the session rows need the
     * reasons whether or not the table is on screen.
     *
     * `quiet` is for the background poll: a minute-by-minute read that nobody
     * asked for must not put an error banner on a table the reader is not even
     * looking at. The reasons already on screen stay as they are, and the next
     * poll tries again.
     */
    async refreshPausedSessions({ quiet = false } = {}) {
        if (typeof this.transport.listPausedSessions !== "function") {
            if (quiet) return;
            this.dispatch({
                type: "budget/loadFailed",
                error: "Providers and budgets are not available on this deployment.",
            });
            return;
        }
        const paused = await this._readBudgetPart(() => this.transport.listPausedSessions());
        if (paused.error && quiet) return;
        this._settleBudgetRead([
            ["paused", "the paused sessions", paused, (v) => v?.sessions || []],
        ]);
    }

    /** An older server has none of these routes. Say so; do not draw zeros. */
    _budgetReadable() {
        if (typeof this.transport.getProviderUsageGrid === "function") return true;
        this.dispatch({
            type: "budget/loadFailed",
            error: "Providers and budgets are not available on this deployment.",
        });
        return false;
    }

    /** One read, kept apart from its siblings so one failure cannot take them all. */
    async _readBudgetPart(run) {
        try {
            return { value: await run(), error: null };
        } catch (error) {
            return { value: null, error: budgetRefusalMessage(error) };
        }
    }

    /**
     * Turn the reads into state.
     *
     * Whatever came back is written; whatever failed is named. A partial
     * failure is worth the two dispatches: the parts that arrived are worth
     * having, and the part that did not arrive has to say so rather than
     * showing the last numbers as if they were current.
     */
    _settleBudgetRead(parts) {
        const loaded = {};
        const failures = [];
        for (const [key, label, read, pick] of parts) {
            if (read.error) failures.push({ label, error: read.error });
            else loaded[key] = pick(read.value);
        }
        if (Object.keys(loaded).length === 0) {
            // Everything failed, which nearly always means one cause — signed
            // out, server down. Two copies of one sentence is not two facts,
            // so the server's own words go up once.
            this.dispatch({ type: "budget/loadFailed", error: failures[0]?.error || "The read failed." });
            return;
        }
        this.dispatch({ type: "budget/loaded", ...loaded });
        if (failures.length === 0) return;
        const message = failures.map((f) => `${f.label} could not be read: ${f.error}`).join(" ");
        // WHICH half failed decides what is marked. `budget/loadFailed` sets
        // the TABLE's error, and firing it when the paused list alone failed
        // put a red "these numbers are from an earlier read" over numbers
        // that had just been read successfully — while the genuinely old
        // waiting line underneath carried no mark at all. Exactly backwards.
        const gridFailed = parts.some(([key, , read]) => key === "grid" && read.error);
        this.dispatch(gridFailed
            ? { type: "budget/loadFailed", error: message }
            : { type: "budget/pausedFailed", error: message });
    }

    /**
     * Every change to a provider, in one shape: run it, re-read the table, and
     * hand the caller back what happened.
     *
     * Nothing throws. A sheet gets `{ok, error, code, result}` and renders the
     * refusal where the person is looking; the same message also goes to the
     * status line for anyone who has already closed the sheet.
     */
    async _runBudgetChange(run) {
        try {
            const result = await run();
            await this.loadProviderTable();
            const after = this.getState().budget || {};
            // A limit that changed moves the chart's dashed line, so the chart
            // is re-read with the table rather than left describing the old one.
            if (after.selectedProvider) {
                await this.loadProviderSeries(after.selectedProvider, after.selectedScope || "*");
            }
            return { ok: true, error: null, code: null, result: result ?? null };
        } catch (error) {
            const message = budgetRefusalMessage(error);
            this.dispatch({ type: "ui/status", text: message });
            // A refusal is often the world having moved — the provider was
            // already deleted, the limit already gone. Re-reading here is
            // what stops the table keeping a row the server says is not
            // there, with a chart under it saying "no usage".
            await this.loadProviderTable().catch(() => {});
            return { ok: false, error: message, code: error?.code || null, result: null };
        }
    }

    /** A change this deployment cannot make at all, reported like any other refusal. */
    _refuseBudgetChange(message) {
        this.dispatch({ type: "ui/status", text: message });
        return { ok: false, error: message, code: "UNSUPPORTED", result: null };
    }

    /**
     * Create a provider. `shared` makes one anyone may spend from (admins
     * only); otherwise it is the caller's own, on their own credentials, and
     * nobody else sees it. The name is permanent — sessions refer to it.
     */
    async createProvider({ name, type, credentials, baseUrl = null, shared = false } = {}) {
        const op = shared ? "createProvider" : "createMyProvider";
        if (typeof this.transport[op] !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport[op]({ name, type, credentials, baseUrl }));
    }

    /**
     * Delete a provider. Which door it goes through follows the provider's
     * own class, read from the table already on screen: a shared provider is
     * an admin's to remove, a personal one is its owner's. The result carries
     * `movedSessions` — how many sessions moved to their default model — and
     * `waitingSessions` — how many had no default and now wait on a name that
     * no longer resolves.
     */
    async deleteProvider(name, { shared = null } = {}) {
        const known = (this.getState().budget?.grid || [])
            .find((row) => row?.providerName === name && row?.rowKind !== "model");
        const isShared = shared === null ? known?.class === "shared" : shared === true;
        const op = isShared ? "deleteProvider" : "deleteMyProvider";
        if (typeof this.transport[op] !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport[op](name));
    }

    /**
     * Save one limit. The same (period, scope) replaces what was there, and
     * the limit counts from what the period has ALREADY spent — it never
     * resets anything. The result's `seededTokens` is that already-counted
     * number, which the editor uses to warn that saving pauses sessions now.
     */
    async setProviderLimit({ provider, period, model = null, tokens } = {}) {
        if (typeof this.transport.setProviderLimit !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.setProviderLimit({ name: provider, period, model, tokens }));
    }

    /** Drop one limit. Removing one only ever grants room; usage history is kept. */
    async removeProviderLimit({ provider, period, model = null } = {}) {
        if (typeof this.transport.removeProviderLimit !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.removeProviderLimit({ name: provider, period, model }));
    }

    /**
     * The share of each of a shared provider's limits one person may use.
     * 100 means no per-person ceiling. It is derived live from the limit as
     * it stands, so there is nothing to re-stamp when a limit changes.
     */
    async setProviderAllowance({ provider, pct } = {}) {
        if (typeof this.transport.setProviderAllowance !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.setProviderAllowance({ name: provider, pct }));
    }

    /**
     * Place or release a hold. A hold stops new turns against a provider
     * until it is released, independently of every limit. With neither an end
     * time nor `release` it has no end.
     */
    async setProviderHold({ provider, untilUtc = null, release = false } = {}) {
        if (typeof this.transport.setProviderHold !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.setProviderHold({ name: provider, untilUtc, release }));
    }

    /**
     * The cluster default tuple: what system sessions run, and what anyone
     * who set no default of their own gets. It must name a SHARED provider,
     * and the model half must belong to it — the database refuses anything
     * else, in words.
     */
    async setClusterDefault(tuple) {
        if (typeof this.transport.setClusterDefault !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.setClusterDefault(tuple));
    }

    /** The caller's own prefill for new sessions. A null tuple clears it. */
    async setMyDefault(tuple) {
        if (typeof this.transport.setMyDefault !== "function") {
            return this._refuseBudgetChange("Providers and budgets are not available on this deployment.");
        }
        return this._runBudgetChange(() => this.transport.setMyDefault(tuple));
    }
    async ensureExecutionHistory(sessionId, { force = false } = {}) {
        if (!sessionId || typeof this.transport.getExecutionHistory !== "function") return null;
        const current = this.getState().executionHistory?.bySessionId?.[sessionId] || null;
        const now = Date.now();
        if (!force && current?.loading) return current;
        if (!force && current && Number.isFinite(current.fetchedAt) && (now - current.fetchedAt) < 15_000) {
            return current;
        }
        this.dispatch({ type: "executionHistory/loading", sessionId });
        try {
            const events = await this.transport.getExecutionHistory(sessionId);
            this.dispatch({
                type: "executionHistory/loaded",
                sessionId,
                events: events || [],
                fetchedAt: Date.now(),
            });
        } catch (error) {
            console.error("[executionHistory] fetch error:", error?.message || error);
            this.dispatch({
                type: "executionHistory/error",
                sessionId,
                error: error?.message || String(error),
                fetchedAt: Date.now(),
            });
        }
        return this.getState().executionHistory?.bySessionId?.[sessionId] || null;
    }

    async ensureFilesForScope(scope = selectFilesScope(this.getState()), { force = false } = {}) {
        const sessionIds = selectFileSessionIdsForScope(this.getState(), scope);
        if (sessionIds.length === 0) {
            return scope === "allSessions" ? [] : null;
        }
        if (scope === "allSessions" || sessionIds.length > 1) {
            return Promise.allSettled(sessionIds.map((sessionId) => this.ensureFilesForSession(sessionId, { force })));
        }
        return this.ensureFilesForSession(sessionIds[0], { force });
    }

    async ensureSelectedFilePreview() {
        const selectedItem = selectSelectedFileBrowserItem(this.getState());
        if (!selectedItem?.sessionId || !selectedItem?.filename) return null;
        return this.ensureFilePreview(selectedItem.sessionId, selectedItem.filename).catch(() => null);
    }

    async ensureFilesForSession(sessionId, { force = false } = {}) {
        if (!sessionId || typeof this.transport.listArtifacts !== "function") return null;
        // Folder and Terminated rows are not sessions: they have no files (R4).
        if (isVirtualSessionRowId(sessionId)) return null;

        const current = this.getState().files.bySessionId[sessionId];
        if (!force && current?.loading) return current;
        // A short TTL rather than force-on-every-call. Forcing unconditionally
        // made the periodic inspector refresh refetch every cycle, which
        // re-rendered the list and made it visibly flicker. Caching forever was
        // the original bug. Ten seconds keeps a live agent's new artifacts
        // appearing on their own without hammering the API.
        const age = Date.now() - (Number(current?.fetchedAt) || 0);
        if (!force && current?.loaded && age < FILES_LIST_TTL_MS) {
            if (current.selectedFilename) {
                await this.ensureFilePreview(sessionId, current.selectedFilename).catch(() => {});
            }
            return current;
        }

        this.dispatch({ type: "files/sessionLoading", sessionId });
        try {
            const entries = await this.transport.listArtifacts(sessionId);
            const fetchedAt = Date.now();
            this.dispatch({
                type: "files/sessionLoaded",
                sessionId,
                entries,
                fetchedAt,
            });
            const nextState = this.getState().files.bySessionId[sessionId];
            if (nextState?.selectedFilename) {
                await this.ensureFilePreview(sessionId, nextState.selectedFilename).catch(() => {});
            }
            return nextState;
        } catch (error) {
            this.dispatch({
                type: "files/sessionError",
                sessionId,
                error: error?.message || String(error),
            });
            return null;
        }
    }

    async ensureFilePreview(sessionId, filename, { force = false } = {}) {
        if (!sessionId || !filename || typeof this.transport.downloadArtifact !== "function") return null;

        const current = this.getState().files.bySessionId[sessionId];
        const preview = current?.previews?.[filename];
        // A live artifact change (noteArtifactChanged) supersedes every read started before it, and makes the
        // cached metadata stale.
        const staleEntry = this._staleArtifactEntries?.get(sessionId)?.has(filename) === true;
        let entry = staleEntry ? null : findArtifactEntry(current?.entries, filename);
        if (!force && preview?.loading) return preview;
        if (!force && preview && (preview.content !== undefined || preview.error)) {
            return preview;
        }
        const readKey = `${sessionId}\u0000${filename}`;
        const read = { superseded: false };
        if (!this._previewReads) this._previewReads = new Map();
        if (!this._previewReads.has(readKey)) this._previewReads.set(readKey, new Set());
        this._previewReads.get(readKey).add(read);
        const superseded = () => read.superseded;
        try {
            if (!entry && typeof this.transport.getArtifactMetadata === "function") {
                try {
                    entry = await this.transport.getArtifactMetadata(sessionId, filename);
                } catch {
                    entry = null;
                }
                if (superseded()) return null;
                if (staleEntry && entry) {
                    const stale = this._staleArtifactEntries?.get(sessionId);
                    stale?.delete(filename);
                    if (stale?.size === 0) this._staleArtifactEntries.delete(sessionId);
                    this.dispatch({ type: "files/entryRefreshed", sessionId, entry });
                }
            }

            this.dispatch({ type: "files/previewLoading", sessionId, filename });
            try {
                const previewPayload = entry?.isBinary === true
                    ? normalizePreviewPayload(filename, "", entry.contentType || "", entry)
                    : normalizePreviewPayload(
                        filename,
                        await this.transport.downloadArtifact(sessionId, filename),
                        entry?.contentType || "",
                        entry,
                    );
                if (superseded()) return null;
                this.dispatch({
                    type: "files/previewLoaded",
                    sessionId,
                    filename,
                    ...previewPayload,
                });
                return previewPayload;
            } catch (error) {
                if (superseded()) return null;
                this.dispatch({
                    type: "files/previewError",
                    sessionId,
                    filename,
                    error: error?.message || String(error),
                });
                return null;
            }
        } finally {
            const reads = this._previewReads?.get(readKey);
            reads?.delete(read);
            if (reads?.size === 0) this._previewReads.delete(readKey);
        }
    }

    buildArtifactPickerItems(artifactLinks = [], httpLinks = []) {
        const items = (artifactLinks || []).map((link) => ({
            id: `${link.sessionId}/${link.filename}`,
            kind: "artifact",
            sessionId: link.sessionId,
            filename: link.filename,
        }));

        for (const link of httpLinks || []) {
            const href = String(link?.href || "").trim();
            if (!href) continue;
            items.push({
                id: `url:${href}`,
                kind: "url",
                href,
                text: String(link?.text || href).trim() || href,
            });
        }

        if ((artifactLinks || []).length > 1) {
            items.push({
                id: "__downloadAll__",
                kind: "downloadAll",
            });
        }

        return items;
    }

    buildArtifactPickerModal({ artifactLinks, httpLinks, previousFocus, selectedId } = {}) {
        const items = this.buildArtifactPickerItems(artifactLinks, httpLinks);
        if (items.length === 0) return null;
        const selectedIndex = items.findIndex((item) => item.id === selectedId);

        return {
            type: "artifactPicker",
            title: "Linked Items",
            previousFocus,
            artifactLinks,
            httpLinks,
            items,
            selectedIndex: selectedIndex >= 0 ? selectedIndex : 0,
            exportDirectory: typeof this.transport.getArtifactExportDirectory === "function"
                ? this.transport.getArtifactExportDirectory()
                : null,
        };
    }

    getArtifactPickerSelectionId() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactPicker") return null;
        return modal.items?.[modal.selectedIndex || 0]?.id || null;
    }

    replaceArtifactPickerModal(selectedId = null) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactPicker") return;

        const nextModal = this.buildArtifactPickerModal({
            artifactLinks: modal.artifactLinks || [],
            httpLinks: modal.httpLinks || [],
            previousFocus: modal.previousFocus,
            selectedId: selectedId || this.getArtifactPickerSelectionId(),
        });

        if (!nextModal) {
            this.dispatch({ type: "ui/modal", modal: null });
            this.dispatch({ type: "ui/status", text: "No linked artifacts or URLs in the current chat view" });
            return;
        }

        this.dispatch({ type: "ui/modal", modal: nextModal });
    }

    async saveArtifactDownload(sessionId, filename) {
        if (typeof this.transport.saveArtifactDownload !== "function") {
            this.dispatch({ type: "ui/status", text: "Artifact download is not supported by this transport" });
            return null;
        }

        try {
            const download = await this.transport.saveArtifactDownload(sessionId, filename);
            this.dispatch({
                type: "files/downloaded",
                sessionId,
                filename,
                localPath: download?.localPath || "",
                downloadedAt: Date.now(),
            });
            const activeSessionId = this.getState().sessions.activeSessionId;
            const shouldRefreshFiles = sessionId === activeSessionId || this.getState().ui.inspectorTab === "files";
            if (shouldRefreshFiles) {
                await this.ensureFilesForSession(sessionId, { force: true }).catch(() => null);
                if (sessionId === activeSessionId) {
                    this.dispatch({
                        type: "files/select",
                        sessionId,
                        filename,
                    });
                    if (this.getState().ui.inspectorTab === "files") {
                        await this.ensureFilePreview(sessionId, filename, { force: true }).catch(() => null);
                    }
                }
            }
            return download;
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Download failed: ${error?.message || String(error)}`,
            });
            return null;
        }
    }

    async openSelectedFileInDefaultApp() {
        const state = this.getState();
        const selectedItem = selectSelectedFileBrowserItem(state);
        if (!selectedItem?.sessionId || !selectedItem?.filename) {
            this.dispatch({
                type: "ui/status",
                text: state.sessions.activeSessionId || selectFilesScope(state) === "allSessions"
                    ? "No file selected"
                    : "No session selected",
            });
            return;
        }
        const { sessionId, filename: selectedFilename } = selectedItem;
        const scope = selectFilesScope(state);
        if (typeof this.transport.openPathInDefaultApp !== "function") {
            this.dispatch({ type: "ui/status", text: "Opening files in the default app is not supported by this transport" });
            return;
        }

        let localPath = state.files.bySessionId[sessionId]?.downloads?.[selectedFilename]?.localPath || null;
        if (!localPath) {
            this.dispatch({
                type: "ui/status",
                text: `Downloading ${selectedFilename} to open it...`,
            });
            const download = await this.saveArtifactDownload(sessionId, selectedFilename);
            localPath = download?.localPath || null;
        }

        if (!localPath) {
            this.dispatch({
                type: "ui/status",
                text: `Open failed: could not save ${selectedFilename} locally`,
            });
            return;
        }

        try {
            await this.transport.openPathInDefaultApp(localPath);
            this.dispatch({
                type: "ui/status",
                text: scope === "allSessions"
                    ? `Opened ${shortSessionIdValue(sessionId)} ${selectedFilename} in the default app`
                    : `Opened ${selectedFilename} in the default app`,
            });
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Open failed: ${error?.message || String(error)}`,
            });
        }
    }

    async downloadSelectedArtifact() {
        const selectedItem = selectSelectedFileBrowserItem(this.getState());
        if (!selectedItem?.sessionId || !selectedItem?.filename) {
            this.dispatch({ type: "ui/status", text: "No artifact selected" });
            return null;
        }
        this.dispatch({
            type: "ui/status",
            text: `Downloading ${selectedItem.filename}...`,
        });
        const download = await this.saveArtifactDownload(selectedItem.sessionId, selectedItem.filename);
        if (!download?.localPath) return null;
        this.dispatch({
            type: "ui/status",
            text: `Downloaded ${selectedItem.filename}`,
        });
        return download;
    }

    /**
     * Bulk selection on the artifact list.
     *
     * Marking never moves selectedArtifactId, so the preview keeps showing the
     * artifact it was already on while you mark others for deletion.
     */
    toggleArtifactMark(item) {
        if (!item?.id) return;
        this.dispatch({ type: "files/toggleMark", artifactId: item.id });
    }

    /** Shift-click: mark the contiguous run between the anchor and `item`. */
    markArtifactRange(item) {
        if (!item?.id) return;
        const items = selectFileBrowserItems(this.getState());
        const marked = this.getState().files.markedIds || [];
        const anchorId = marked.length > 0 ? marked[marked.length - 1] : this.getState().files.selectedArtifactId;
        const from = items.findIndex((entry) => entry.id === anchorId);
        const to = items.findIndex((entry) => entry.id === item.id);
        if (to < 0) return;
        if (from < 0) {
            this.dispatch({ type: "files/toggleMark", artifactId: item.id });
            return;
        }
        const [lo, hi] = from <= to ? [from, to] : [to, from];
        const range = items.slice(lo, hi + 1).map((entry) => entry.id);
        this.dispatch({ type: "files/setMarks", artifactIds: [...new Set([...marked, ...range])] });
    }

    clearArtifactMarks() {
        this.dispatch({ type: "files/clearMarks" });
    }

    /** Delete every marked artifact. Confirms once for the whole batch. */
    async deleteMarkedArtifacts({ confirmed = false } = {}) {
        const state = this.getState();
        const markedIds = state.files.markedIds || [];
        if (markedIds.length === 0) {
            this.dispatch({ type: "ui/status", text: "No artifacts marked" });
            return false;
        }
        if (typeof this.transport.deleteArtifact !== "function") {
            this.dispatch({ type: "ui/status", text: "Artifact deletion is not supported by this transport" });
            return false;
        }
        if (!confirmed) {
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Delete Artifacts",
                    message: `Delete ${markedIds.length} artifact${markedIds.length === 1 ? "" : "s"}? This action cannot be undone.`,
                    confirmLabel: `Delete ${markedIds.length}`,
                    action: "deleteMarkedArtifacts",
                    previousFocus: state.ui.focusRegion,
                },
            });
            return false;
        }

        const touchedSessions = new Set();
        let deleted = 0;
        const failures = [];
        for (const id of markedIds) {
            const slash = String(id).indexOf("/");
            if (slash <= 0) continue;
            const sessionId = id.slice(0, slash);
            const filename = id.slice(slash + 1);
            try {
                await this.transport.deleteArtifact(sessionId, filename);
                this.dispatch({ type: "files/deleted", sessionId, filename });
                touchedSessions.add(sessionId);
                deleted += 1;
            } catch (error) {
                // Keep going: one failure should not strand the rest of the batch.
                failures.push(`${filename}: ${error?.message || String(error)}`);
            }
        }
        for (const sessionId of touchedSessions) {
            await this.ensureFilesForSession(sessionId, { force: true }).catch(() => null);
        }
        this.dispatch({ type: "files/clearMarks" });
        this.dispatch({
            type: "ui/status",
            text: failures.length > 0
                ? `Deleted ${deleted}, ${failures.length} failed — ${failures[0]}`
                : `Deleted ${deleted} artifact${deleted === 1 ? "" : "s"}`,
        });
        return failures.length === 0;
    }

    async deleteSelectedArtifact({ confirmed = false } = {}) {
        const state = this.getState();
        const selectedItem = selectSelectedFileBrowserItem(state);
        if (!selectedItem?.sessionId || !selectedItem?.filename) {
            this.dispatch({ type: "ui/status", text: "No artifact selected" });
            return false;
        }

        const scope = selectFilesScope(state);
        const artifactLabel = scope === "allSessions"
            ? `${shortSessionIdValue(selectedItem.sessionId)} ${selectedItem.filename}`
            : selectedItem.filename;

        if (!confirmed) {
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Delete Artifact",
                    message: `Delete artifact "${artifactLabel}"? This action cannot be undone.`,
                    confirmLabel: "Delete",
                    action: "deleteArtifact",
                    sessionId: selectedItem.sessionId,
                    filename: selectedItem.filename,
                    previousFocus: state.ui.focusRegion,
                },
            });
            return false;
        }

        if (typeof this.transport.deleteArtifact !== "function") {
            this.dispatch({ type: "ui/status", text: "Artifact deletion is not supported by this transport" });
            return false;
        }

        try {
            await this.transport.deleteArtifact(selectedItem.sessionId, selectedItem.filename);
            this.dispatch({
                type: "files/deleted",
                sessionId: selectedItem.sessionId,
                filename: selectedItem.filename,
            });
            await this.ensureFilesForSession(selectedItem.sessionId, { force: true }).catch(() => null);
            const nextSelectedItem = selectSelectedFileBrowserItem(this.getState());
            if (nextSelectedItem?.sessionId && nextSelectedItem?.filename) {
                await this.ensureFilePreview(nextSelectedItem.sessionId, nextSelectedItem.filename).catch(() => null);
            }
            this.dispatch({
                type: "ui/status",
                text: scope === "allSessions"
                    ? `Deleted ${shortSessionIdValue(selectedItem.sessionId)} ${selectedItem.filename}`
                    : `Deleted ${selectedItem.filename}`,
            });
            return true;
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Delete failed: ${error?.message || String(error)}`,
            });
            return false;
        }
    }

    async openArtifactPicker() {
        const state = this.getState();
        const activeSessionId = state.sessions.activeSessionId;
        if (!activeSessionId) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }

        const artifactLinks = selectActiveArtifactLinks(state);
        const httpLinks = selectActiveHttpLinks(state);
        if (artifactLinks.length === 0 && httpLinks.length === 0) {
            this.dispatch({ type: "ui/status", text: "No linked artifacts or URLs in the current chat view" });
            return;
        }

        const preferredSelectedFilename = this.getState().files.bySessionId[activeSessionId]?.selectedFilename || null;
        const preferredSelectedId = preferredSelectedFilename
            ? `${activeSessionId}/${preferredSelectedFilename}`
            : null;
        const nextModal = this.buildArtifactPickerModal({
            artifactLinks,
            httpLinks,
            previousFocus: state.ui.focusRegion,
            selectedId: preferredSelectedId,
        });

        if (!nextModal) {
            this.dispatch({ type: "ui/status", text: "No linked artifacts or URLs in the current chat view" });
            return;
        }

        this.dispatch({ type: "ui/modal", modal: nextModal });
        this.dispatch({ type: "ui/status", text: "Select a linked item and press Enter to open or download it" });
    }

    async downloadArtifactModalSelection() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactPicker") return;

        const selectedItem = modal.items?.[modal.selectedIndex || 0];
        if (!selectedItem) return;

        if (selectedItem.kind === "url") {
            if (typeof this.transport.openUrlInDefaultBrowser !== "function") {
                this.dispatch({ type: "ui/status", text: "Opening URLs is not supported by this transport" });
                return;
            }

            this.dispatch({
                type: "ui/status",
                text: `Opening ${selectedItem.href}...`,
            });
            await this.transport.openUrlInDefaultBrowser(selectedItem.href);
            this.replaceArtifactPickerModal(selectedItem.id);
            this.dispatch({
                type: "ui/status",
                text: `Opened ${selectedItem.href}`,
            });
            return;
        }

        if (selectedItem.kind === "downloadAll") {
            const pending = (modal.items || []).filter((item) => {
                if (item.kind !== "artifact") return false;
                const download = this.getState().files.bySessionId[item.sessionId]?.downloads?.[item.filename];
                return !download?.localPath;
            });

            if (pending.length === 0) {
                this.dispatch({ type: "ui/status", text: "All artifacts already downloaded" });
                return;
            }

            this.dispatch({
                type: "ui/status",
                text: `Downloading ${pending.length} artifacts...`,
            });

            let downloadedCount = 0;
            for (const item of pending) {
                const download = await this.saveArtifactDownload(item.sessionId, item.filename);
                if (download?.localPath) downloadedCount += 1;
            }

            this.replaceArtifactPickerModal(selectedItem.id);
            this.dispatch({
                type: "ui/status",
                text: `Downloaded ${downloadedCount}/${pending.length} artifacts`,
            });
            return;
        }

        this.dispatch({
            type: "ui/status",
            text: `Downloading ${selectedItem.filename}...`,
        });
        const download = await this.saveArtifactDownload(selectedItem.sessionId, selectedItem.filename);
        if (!download?.localPath) return;

        this.replaceArtifactPickerModal(selectedItem.id);
        this.dispatch({
            type: "ui/status",
            text: `Downloaded ${selectedItem.filename}`,
        });
    }

    async moveFileSelection(delta) {
        const scope = selectFilesScope(this.getState());
        await this.ensureFilesForScope(scope);
        const items = selectFileBrowserItems(this.getState());
        if (items.length === 0) return;

        const currentItem = selectSelectedFileBrowserItem(this.getState()) || items[0];
        const currentIndex = Math.max(0, items.findIndex((item) => item.id === currentItem?.id));
        const nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + delta));
        const nextItem = items[nextIndex];
        if (!nextItem?.sessionId || !nextItem?.filename) return;

        if (scope === "allSessions") {
            this.dispatch({
                type: "files/selectGlobal",
                artifactId: nextItem.id,
            });
        } else {
            this.dispatch({
                type: "files/select",
                sessionId: nextItem.sessionId,
                filename: nextItem.filename,
            });
        }
        await this.ensureFilePreview(nextItem.sessionId, nextItem.filename).catch(() => {});
        this.dispatch({
            type: "ui/status",
            text: scope === "allSessions"
                ? `Previewing ${shortSessionIdValue(nextItem.sessionId)} ${nextItem.filename}`
                : `Previewing ${nextItem.filename}`,
        });
    }

    async selectFileBrowserItem(item) {
        if (!item?.sessionId || !item?.filename) return;
        this.dispatch({ type: "files/previewOrigin", origin: "list" });
        const scope = selectFilesScope(this.getState());
        if (scope === "allSessions") {
            this.dispatch({
                type: "files/selectGlobal",
                artifactId: item.id,
            });
        } else {
            this.dispatch({
                type: "files/select",
                sessionId: item.sessionId,
                filename: item.filename,
            });
        }
        await this.ensureFilePreview(item.sessionId, item.filename).catch(() => {});
        this.dispatch({
            type: "ui/status",
            text: scope === "allSessions"
                ? `Previewing ${shortSessionIdValue(item.sessionId)} ${item.filename}`
                : `Previewing ${item.filename}`,
        });
    }

    toggleFilePreviewFullscreen() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        const fileState = state.files.bySessionId[sessionId];
        const isCurrentlyFullscreen = Boolean(state.files.fullscreen);
        // Allow exiting fullscreen unconditionally. Block entering it
        // when no file is selected — but tell the user *why* the button
        // appeared to do nothing instead of failing silently.
        if (!isCurrentlyFullscreen && !fileState?.selectedFilename) {
            this.dispatch({
                type: "ui/status",
                text: "Select a file before entering fullscreen",
            });
            return;
        }
        const nextFullscreen = !isCurrentlyFullscreen;
        this.dispatch({
            type: "files/fullscreen",
            fullscreen: nextFullscreen,
        });
        this.dispatch({
            type: "ui/status",
            text: nextFullscreen
                ? `Fullscreen files browser: ${fileState?.selectedFilename || ""}`
                : `Closed fullscreen files browser`,
        });
    }

    toggleFocusedPaneFullscreen() {
        const state = this.getState();
        const focusRegion = state.ui.focusRegion;
        const currentFullscreenPane = state.ui.fullscreenPane || null;
        const targetPane = focusRegion === FOCUS_REGIONS.PROMPT
            ? currentFullscreenPane
            : focusRegion;
        if (!FULLSCREENABLE_PANES.has(targetPane)) return;
        if (targetPane === FOCUS_REGIONS.INSPECTOR && state.ui.inspectorTab === "files") return;

        const nextFullscreenPane = currentFullscreenPane === targetPane ? null : targetPane;
        this.dispatch({
            type: "ui/fullscreenPane",
            fullscreenPane: nextFullscreenPane,
        });
        this.dispatch({
            type: "ui/status",
            text: nextFullscreenPane
                ? `Fullscreen ${targetPane} pane`
                : `Closed fullscreen ${targetPane} pane`,
        });
        if (!nextFullscreenPane && focusRegion === FOCUS_REGIONS.PROMPT) {
            this.setFocus(targetPane);
        }
    }

    openFilesFilter() {
        const scope = selectFilesScope(this.getState());
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "filesFilter",
                title: "Files Filter",
                previousFocus: this.getState().ui.focusRegion,
                selectedIndex: 0,
                items: [
                    {
                        id: "scope",
                        label: "Scope",
                        description: "Choose whether the files browser shows the selected session tree or aggregates exported files across all sessions.",
                        options: [
                            { id: "selectedSession", label: "Selected session tree" },
                            { id: "allSessions", label: "All sessions" },
                        ],
                    },
                ],
            },
        });
        this.dispatch({
            type: "ui/status",
            text: `Editing files filter: Scope = ${scope === "allSessions" ? "All sessions" : "Selected session tree"}`,
        });
    }

    /**
     * Latch a navigation intent (deep link) onto a session id. The intent
     * outranks in-memory selection and the profile's activeSessionId until
     * the user navigates manually or changes a filter. Also the retry path
     * for a failed intent: re-latching resets it to pending.
     */
    setNavigationIntent(sessionId) {
        const id = String(sessionId || "").trim();
        if (!id) return;
        this.dispatch({ type: "sessions/navigationIntent", sessionId: id });
        const state = this.getState();
        if (state.sessions.byId[id]) {
            this.loadSession(id).catch((error) => {
                this.dispatch({
                    type: "sessions/navigationIntentFailed",
                    sessionId: id,
                    errorKind: classifyNavigationLoadError(error),
                });
            });
            return;
        }
        if (Object.keys(state.sessions.byId).length > 0) {
            this.scheduleSessionsRefresh(0);
        }
    }

    async loadSession(requestedId, { keepWorkflowRow = false } = {}) {
        if (!requestedId) return;
        // Plan 3 (R4, R11): a Terminated row is not a session. Choosing it moves the list selection onto it and loads
        // nothing; the active session and its chat stay, and a load of it still in flight is not cancelled.
        if (isTerminatedRowId(requestedId)) {
            this.dispatch({ type: "sessions/selected", sessionId: requestedId });
            return;
        }
        const navigationGeneration = this.navigationGeneration = (this.navigationGeneration || 0) + 1;
        // MoA panel controllers run no catalog loop: a panel reads the
        // viewer's steering decision when it loads its session.
        void this.refreshSteeringFeature();
        // Workflow Simplified (S4): a Workflow row loads the session of the session that owns it; the reducer maps the
        // selection (the Workflow shows in that session's Workflow tab). Choosing the session itself again clears the row;
        // `keepWorkflowRow` loads the selected session without choosing it again (the list's own reload of the selection,
        // after a link to a Workflow mapped it to its session).
        const before = this.getState().sessions;
        const target = workflowSelectionTarget(before.byId, requestedId);
        const sessionId = target ? target.ownerId : requestedId;
        const active = before.activeSessionId;
        const rowChanged = target ? before.workflowRowId !== requestedId : Boolean(before.workflowRowId) && !keepWorkflowRow;
        if (active !== sessionId || rowChanged) {
            if (active !== sessionId && this.getState().ui.promptEdit) {
                this.exitPendingPromptEdit({ restoreDraft: true });
            }
            this.dispatch({ type: "sessions/selected", sessionId: requestedId });
            if (active !== sessionId) {
                // Sequence-tab turn selection/expansion is per-session; clear it on
                // switch so a stale turn index doesn't carry into another session.
                this.dispatch({ type: "ui/sequenceExpandedTurns", turns: [] });
                this.dispatch({ type: "ui/sequenceSelectedTurn", turn: null });
            }
        }
        if (this.getState().sessions.byId[sessionId]?.isGroup || isVirtualSessionRowId(sessionId)) {
            this.detachActiveSession();
            return;
        }
        // Independent reads share one network-latency window. Cached chat stays visible.
        await Promise.all([
            this.ensureSessionHistory(sessionId, { force: true }),
            this.syncSessionDetail(sessionId).catch(() => {}),
        ]);
        if (this.navigationGeneration !== navigationGeneration
            || this.getState().sessions.activeSessionId !== sessionId) return;
        this.attachActiveSession(sessionId);
        this.ensureInspectorData().catch(() => {});
        // The Workflow badge (O6) counts Workflows waiting for input: their read models say so.
        this.ensureWorkflowChildModels(sessionId);
        // Canvas snapshot rides the selection burst. Invalidate-then-fetch on
        // every selection, deliberately: the live event stream only covers the
        // ATTACHED session, so a session's canvas knowledge goes stale the
        // moment you switch away — re-selection is the continuity break, and
        // one indexed limit-1 row is noise against the burst above.
        this.dispatch({ type: "canvas/snapshotInvalidate", sessionId });
        this.ensureCanvasSnapshot(sessionId).catch(() => {});
    }

    /**
     * Reconcile outbox state against a single CMS event. Removes outbox items
     * whose `clientMessageIds` were observed as a durable `user.message`
     * (or a legacy merged `system.message` carrying those exact identities)
     * (acknowledged → drop the local optimistic item) or as a
     * `pending_messages.cancelled` (cancel confirmed → drop the cancelling
     * item). Pure side-effect helper that is safe to call repeatedly.
     *
     * Must be invoked from BOTH per-event paths (`mergeSessionEvent`) and
     * bulk-load paths (`ensureSessionHistory`). Bulk loads previously skipped
     * this and left outbox items stranded as "queued" or "cancelling" forever
     * even after the durable event was already in CMS.
     *
     * Session turn control: a pending Stop's notice is the same kind of local
     * state; it goes when that Stop's `session.control_outcome` arrives.
     *
     * `exact`: an old event re-read after the fact (already in history, a
     * history load or expansion, a MoA panel's loaded history, a receipt
     * re-check) acknowledges only by client message id. A text match there could clear a newer item that
     * repeats an earlier message's text.
     */
    reconcileOutboxAgainstEvent(sessionId, event, { exact = false } = {}) {
        if (!sessionId || !event) return;
        if (event.eventType === "session.control_outcome") {
            const notice = this._turnControlEntry(sessionId).stopNotice;
            if (notice?.reason === "stop_pending" && notice.controlSeq === Number(event.data?.seq)) {
                this._setTurnControl(sessionId, { stopNotice: null });
            }
            this._applyConvertOutcome(sessionId, Number(event.data?.seq), event.data?.outcome);
        }
        if (event.eventType === "user.steer" && typeof event.data?.replacesClientMessageId === "string") {
            this._linkConvertSteer(sessionId, event.data.requestId, Number(event.seq));
        }
        if (event.eventType === "session.steer_confirmed") this._applyConvertConfirmed(sessionId, Number(event.data?.seq));
        if (event.eventType === "user.message" || event.eventType === "system.message") {
            const content = event?.data?.content;
            const clientMessageIds = Array.isArray(event?.data?.clientMessageIds)
                ? event.data.clientMessageIds.filter((id) => typeof id === "string")
                : (typeof event?.data?.clientMessageId === "string" ? [event.data.clientMessageId] : []);
            if (clientMessageIds.length > 0) {
                for (const id of clientMessageIds) {
                    // Older workers classified a merged internal + user turn
                    // from its leading protocol marker. The preserved IDs are
                    // still an exact receipt. Never text-match a system event:
                    // its content can quote unrelated pending user input. Nor
                    // a message with ids: another tab can send the same text.
                    this.acknowledgeOutboxPrompt(sessionId, undefined, id);
                }
            } else if (!exact && event.eventType === "user.message" && typeof content === "string" && content.trim()) {
                // Fallback: text-match acknowledgement until clientMessageId is
                // plumbed through every layer.
                this.acknowledgeOutboxPrompt(sessionId, content);
            }
            return;
        }
        if (event.eventType === "pending_messages.cancelled") {
            const clientMessageIds = Array.isArray(event?.data?.clientMessageIds)
                ? event.data.clientMessageIds.filter((id) => typeof id === "string")
                : (typeof event?.data?.clientMessageId === "string" ? [event.data.clientMessageId] : []);
            this.acknowledgeCancelledOutboxPrompt(sessionId, clientMessageIds);
            return;
        }
        if (event.eventType === "session.fifo_overflow") {
            this.markUndeliveredOutboxPrompt(sessionId, event, { exact });
            return;
        }
        // The server dropped a resend whose ids it already holds: the earlier
        // send was accepted. Its receipt, if recorded, may predate what this
        // controller loaded, so re-read the receipts once. An item whose
        // original has not run yet stays queued until its own receipt.
        if (event.eventType === "session.message_duplicate_suppressed") {
            const duplicates = new Set(Array.isArray(event.data?.duplicateClientMessageIds) ? event.data.duplicateClientMessageIds : []);
            const waiting = this.getSessionOutbox(sessionId).some((item) => (
                Array.isArray(item?.clientMessageIds) && item.clientMessageIds.some((id) => duplicates.has(id))));
            if (waiting) this.recheckOutboxReceipts(sessionId).catch(() => {});
        }
    }

    /**
     * Act on a `session.artifact_presented` event from the live stream.
     *
     * Separate from mergeSessionEvent so the guards are testable on their own
     * and so the merge path stays a straight line. Returns whether it revealed.
     */
    maybeRevealPresentedArtifact(sessionId, event) {
        const filename = String(event?.data?.filename || "").trim();
        if (!filename) return false;
        if (sessionId !== this.getState().sessions.activeSessionId) return false;

        const createdAt = event?.createdAt ? Date.parse(event.createdAt) : Number.NaN;
        if (Number.isFinite(createdAt) && Date.now() - createdAt > PRESENTED_ARTIFACT_FRESHNESS_MS) {
            return false;
        }
        const revealKey = event?.seq != null ? `${sessionId}:${event.seq}` : null;
        if (revealKey && this.revealedPresentedArtifacts?.has(revealKey)) return false;
        if (revealKey) (this.revealedPresentedArtifacts ||= new Set()).add(revealKey);

        // Same destination a user click reaches: desktop gets the reader column
        // (unless fullscreen was explicitly requested), while a phone always
        // presents in its full-viewport overlay rather than mutating desktop
        // column state.
        const fullscreen = event?.data?.fullscreen === true || Boolean(this.mobileView);
        this.revealArtifact(sessionId, filename, fullscreen
            ? { fullscreen: true }
            : { pane: true }).catch(() => {});
        return true;
    }

    /**
     * Apply a live `session.canvas_updated` event: converge content always,
     * flip the right column only when it is unmistakably appropriate.
     *
     * Flip guards (the artifact-presented set, plus the user's own choices):
     * active session only, fresh new draw only, and never
     * after the user has manually toggled away this session — their explicit
     * choice downgrades flips to the unseen-changes badge.
     */
    applyCanvasUpdate(sessionId, event) {
        const rev = Number(event?.data?.rev);
        if (!sessionId || !Number.isFinite(rev) || rev <= 0) return false;
        const slot = canvasSlotOf(event?.data?.slot);
        if (slot === null) return false;
        const key = canvasPrefKey(sessionId, slot);
        const previousRev = this.getState().canvas.bySessionId[key]?.latestRev || 0;
        // A sessions-list seed can learn this revision before its event.
        // Deduplicate events separately so that seed does not swallow a pop.
        if (!this.canvasDrawEventRevisions) this.canvasDrawEventRevisions = new Map();
        const previousEventRev = this.canvasDrawEventRevisions.get(key) || 0;
        this.canvasDrawEventRevisions.set(key, Math.max(rev, previousEventRev));
        const eventSeq = positiveEventSeq(event?.seq);
        this.dispatch({
            type: "canvas/updated",
            sessionId,
            slot,
            ...(typeof event?.data?.name === "string" ? { name: event.data.name } : {}),
            rev,
            ...(eventSeq > 0 ? { eventSeq } : {}),
            note: typeof event?.data?.note === "string" ? event.data.note : "",
            sizeBytes: event?.data?.sizeBytes,
            responseContract: event?.data?.responseContract,
        });

        const state = this.getState();
        if (rev < previousRev || rev <= previousEventRev) return true;
        if (sessionId !== state.sessions.activeSessionId) return true;
        // The opt-out is PER SLOT: leaving one canvas by hand must not
        // silence a different canvas's first draw.
        if (state.canvas.prefs[canvasPrefKey(sessionId, slot)]?.optedOut) return true;
        const createdAt = event?.createdAt ? Date.parse(event.createdAt) : Number.NaN;
        if (Number.isFinite(createdAt) && Date.now() - createdAt > PRESENTED_ARTIFACT_FRESHNESS_MS) {
            return true;
        }
        // canvas/flip rather than a plain mode change: it ticks flipSeq even
        // when the mode is already "canvas", because a phone can be off its
        // canvas tab while the mode state still says canvas — the tick is
        // what brings the tab back. On desktop it also replaces the Workflow
        // tab; only a new draw or an explicit presentation may do that.
        this.dispatch({ type: "canvas/flip", sessionId, slot });
        return true;
    }

    /**
     * The cold-load snapshot: one indexed lookup against the full durable log,
     * fired per session as part of the selection burst and memoized. Its
     * result is definitive both ways — an event means a canvas exists at that
     * rev; nothing means none has ever been drawn. The client never
     * blind-loads canvas.html on a hunch.
     */
    /**
     * A structured response posted by the canvas page, on its way to the
     * agent. The CanvasFrame already proved provenance (the message came from
     * the live canvas iframe and nothing else); this is the rest of the
     * pipeline: validate against the CURRENT revision's contract (no contract
     * → accept nothing), rate-limit (the page is agent-authored JS speaking
     * as the viewer), then send it as a real user message through the
     * ordinary transport path — no outbox, no optimistic chat bubble. The
     * history pipeline recognizes the canonical prefix and keeps it out of
     * the portal chat pane; the transcript still records it for provenance.
     */
    submitCanvasAction(sessionId, message, slot = 1) {
        if (!sessionId) return Promise.resolve({ ok: false, reason: "no session" });
        if (!isCanvasSlot(slot)) return Promise.resolve({ ok: false, reason: "invalid canvas slot" });
        // A session in a workflow agent state's subtree takes no person's input, a canvas action included (design 03;
        // the server refuses it too): its recorded refusal answers here, and nothing is sent.
        const inputNote = selectWorkflowInputNote(this.getState(), sessionId);
        if (inputNote) return Promise.resolve({ ok: false, reason: inputNote });
        // Creator-only, mirrored from the server's enforcement (the server is
        // the authority; this is the friendly refusal). The canvas mutates —
        // a shared viewer may be looking at a different revision than the one
        // the creator is conversing through, so their clicks must not speak.
        // Who may ring is the SERVER's decision (owner, admin, or anyone with
        // session write — interactive-canvas-apps Part E). The client no
        // longer pre-refuses non-owners: a write-shared collaborator's click
        // must reach the agent, and the server's refusal for a read-only
        // viewer comes back as the result's reason.
        const contract = this.getState().canvas.bySessionId[canvasPrefKey(sessionId, slot)]?.responseContract || null;
        const verdict = validateCanvasAction(contract, message);
        if (!verdict.ok) return Promise.resolve(verdict);
        if (!this.canvasActionLimiters) this.canvasActionLimiters = new Map();
        let limiter = this.canvasActionLimiters.get(sessionId);
        if (!limiter) {
            limiter = createCanvasActionLimiter();
            this.canvasActionLimiters.set(sessionId, limiter);
        }
        if (!limiter()) return Promise.resolve({ ok: false, reason: "rate limited" });
        const prompt = formatCanvasActionPrompt(verdict.action, verdict.data);
        return this.transport.sendMessage(sessionId, prompt, { enqueueOnly: true })
            .then(() => {
                this.syncSessionEvents(sessionId).catch(() => {});
                return { ok: true, action: verdict.action };
            })
            .catch((error) => ({ ok: false, reason: error?.message || String(error) }));
    }

    /**
     * Workflow Simplified: keep a Workflow live while a Workflow tab shows it and its session's chat is the active session
     * (the active session alone has a live subscription). Loads its history and merges its live events, as the active
     * session's subscription does; its own events, when it is the active session itself, come from that subscription.
     * Counted per Workflow; returns the function that stops this watch. Never throws.
     *
     * r4 C04: a watch that starts again (the tab showed the Workflow, then its list or another view, then the Workflow)
     * subscribes and then reads the events after the last one loaded (syncSessionEvents, as attachActiveSession does): the
     * events of the time it was not watched are read too. A Workflow that then stays still (a 15-minute wait) never
     * pushes them again, so without the read its lines stayed at the first load.
     */
    watchWorkflow(sessionId) {
        if (!sessionId) return () => {};
        if (!this.workflowWatches) this.workflowWatches = new Map();
        let entry = this.workflowWatches.get(sessionId);
        if (!entry) {
            entry = { count: 0, unsubscribe: null };
            this.workflowWatches.set(sessionId, entry);
            if (typeof this.transport?.subscribeSession === "function") {
                try {
                    entry.unsubscribe = this.transport.subscribeSession(sessionId, (event) => {
                        if (this.activeSessionSubscriptionId === sessionId) return;
                        this.mergeSessionEvent(sessionId, event);
                    }, () => {
                        this.syncSessionEvents(sessionId).catch(() => {});
                    });
                } catch {
                    entry.unsubscribe = null;
                }
            }
            // Review UI3-F6: more than one page of events may have been recorded while it was not watched.
            this.syncSessionEvents(sessionId, { maxPages: WORKFLOW_WATCH_CATCH_UP_PAGES }).catch(() => {});
        }
        entry.count += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            entry.count -= 1;
            if (entry.count > 0) return;
            this.workflowWatches.delete(sessionId);
            try { entry.unsubscribe?.(); } catch {}
        };
    }

    /**
     * Workflow Simplified: read the read models of a session's Workflows that have not ended (at most 10, newest first),
     * so its Workflow badge (O6) and the Workflow rows say which wait for input. Each read is the shared, deduplicated
     * read of that Workflow (ensureWorkflowReadModel); nothing is awaited. `ids` reads those Workflows instead.
     */
    /**
     * Review UI2-F1: read again the models of the active session's Workflows that the Workflow button's dot depends on
     * (workflowAttentionChildIds: those still running, and those whose row changed after their model was read), whether
     * or not a Workflow panel shows them. Each read is the shared one, and an unchanged Workflow's is skipped. Never throws.
     */
    refreshWorkflowAttention() {
        const state = this.getState();
        const ownerId = selectWorkflowTabContext(state).ownerId;
        if (!ownerId) return;
        this.ensureWorkflowChildModels(ownerId, workflowAttentionChildIds(state.sessions.byId, ownerId, state.ui.workflowViews));
    }

    ensureWorkflowChildModels(ownerId, ids = null) {
        if (!ownerId) return;
        const list = Array.isArray(ids) ? ids : workflowActiveChildIds(this.getState().sessions.byId, ownerId);
        for (const id of list) this.ensureWorkflowReadModel(id).catch(() => {});
    }

    async ensureWorkflowDefinition(sessionId, { retry = false } = {}) {
        const state = this.getState();
        if (state.sessions.byId[sessionId]?.sessionKind !== "workflow") return;
        // The read model loads beside the definition, from the authorized read operation; it is never awaited here.
        this.ensureWorkflowReadModel(sessionId, { force: retry }).catch(() => {});
        const view = state.ui.workflowViews?.[sessionId];
        if (view?.definition) return;
        const loaded = state.history.bySessionId.get(sessionId)?.events
            ?.find(event => event.eventType === "workflow.started");
        if (loaded) {
            try {
                this.dispatch({ type: "ui/workflowView", sessionId,
                    view: { definition: workflowDefinition(loaded.data), loading: false, error: null } });
            } catch (error) {
                this.dispatch({ type: "ui/workflowView", sessionId, view: { loading: false, error: error.message } });
            }
            return;
        }
        if (view?.error && !retry) return;
        if (!this.workflowDefinitionRequests) this.workflowDefinitionRequests = new Map();
        if (this.workflowDefinitionRequests.has(sessionId)) return this.workflowDefinitionRequests.get(sessionId);
        const request = (async () => {
            this.dispatch({ type: "ui/workflowView", sessionId, view: { loading: true, error: null } });
            try {
                if (typeof this.transport.getSessionEventsBefore !== "function") {
                    throw new Error("This connection cannot load the workflow definition.");
                }
                const rows = await this.transport.getSessionEventsBefore(
                    sessionId, Number.MAX_SAFE_INTEGER, 1, ["workflow.started"],
                );
                const start = rows.find(event => event.eventType === "workflow.started");
                if (!start) throw new Error("The workflow definition is not available yet. Retry after the workflow starts.");
                this.dispatch({ type: "ui/workflowView", sessionId,
                    view: { definition: workflowDefinition(start.data), loading: false, error: null } });
            } catch (error) {
                this.dispatch({ type: "ui/workflowView", sessionId,
                    view: { loading: false, error: error?.message || String(error) } });
            }
        })();
        this.workflowDefinitionRequests.set(sessionId, request);
        try { await request; } finally { this.workflowDefinitionRequests.delete(sessionId); }
    }

    /**
     * Workflow: load the authorized read model (readWorkflow, GET
     * /sessions/:id/workflow, session:read) into the workflow view as
     * `readModel`, for the run selection it was asked for
     * (`readModelRunId`: `selectedRunId`, null for the live run), with
     * `readModelAfterSeq`: the highest event sequence this session had loaded
     * BEFORE the request (null when its history was not loaded).
     *
     * A request is for one identity: the run selection, the loaded events and
     * the session row's updatedAt (a draft's new revision changes the session
     * row, not its events). Its result, whatever it is, is recorded as
     * `readModelAttempt`, and a request for the same identity is not made
     * again unless forced (Retry): nothing retries on its own, and new events,
     * a session row change or another selection ask again, at most once
     * each.
     *
     * One request runs per session; a call while it runs makes one follow-up
     * after it. A response is the result of its own request only: when a
     * newer request began, the run selection changed or the session is no
     * longer a workflow, it is discarded, failures included, and the
     * follow-up asks for the current selection without waiting for events. A
     * model older than the one shown for the same selection (by its
     * watermark or definition revision) is not applied. WORKFLOW_NOT_FOUND
     * (the session is not, or not yet, a Workflow: its definition
     * commits after its session row) sets `readModelUnavailable` and shows no
     * error; any other failure sets `readModelError` (bounded text) and keeps
     * the last read model.
     */
    /** The identity a read of a Workflow's model is made for now: the run shown, the events loaded and the row's update. */
    workflowReadIdentity(sessionId) {
        const state = this.getState();
        const view = state.ui.workflowViews?.[sessionId] || {};
        const history = state.history.bySessionId.get(sessionId);
        return {
            runId: view.selectedRunId ?? null,
            afterSeq: history ? Number(history.lastSeq) || 0 : null,
            sessionUpdatedAt: state.sessions.byId[sessionId]?.updatedAt ?? null,
        };
    }

    /**
     * Whether ensureWorkflowReadModel would read a Workflow's model now: never read for its identity, or (review UI3-F2) its
     * last read failed and `workflowReadRetryMs` has passed since. Reads changes nothing.
     */
    workflowReadWanted(sessionId) {
        const view = this.getState().ui.workflowViews?.[sessionId] || {};
        if (!workflowReadAttemptCurrent(view.readModelAttempt, this.workflowReadIdentity(sessionId))) return true;
        if (!view.readModelError) return false;
        const failedAt = Number(view.readModelFailedAt);
        return !Number.isFinite(failedAt) || Date.now() - failedAt >= (this.workflowReadRetryMs ?? WORKFLOW_READ_RETRY_MS);
    }

    async ensureWorkflowReadModel(sessionId, { force = false } = {}) {
        if (!sessionId || typeof this.transport?.readWorkflow !== "function") return;
        const state = this.getState();
        const session = state.sessions.byId[sessionId];
        if (session && session.sessionKind !== "workflow") return;
        if (!this.workflowReadModels) this.workflowReadModels = new Map();
        const entry = this.workflowReadModels.get(sessionId) || { generation: 0, inFlight: null, again: false, forceAgain: false };
        this.workflowReadModels.set(sessionId, entry);
        if (entry.inFlight) {
            entry.again = true;
            if (force) entry.forceAgain = true;
            return entry.inFlight;
        }
        const identity = this.workflowReadIdentity(sessionId);
        if (!force && !this.workflowReadWanted(sessionId)) return;
        entry.generation += 1;
        const generation = entry.generation;
        const load = async () => {
            let outcome;
            try {
                outcome = { readModel: await this.transport.readWorkflow(sessionId, identity.runId !== null ? { runId: identity.runId } : {}) };
            } catch (error) {
                outcome = { error };
            }
            entry.inFlight = null;
            const now = this.getState();
            const current = now.ui.workflowViews?.[sessionId] || {};
            const session = now.sessions.byId[sessionId];
            const retained = !session;
            const own = generation === entry.generation
                && (session?.sessionKind === "workflow" || retained)
                && (current.selectedRunId ?? null) === identity.runId;
            if (own && outcome.error) {
                // Review UI3-F2: a failed read records its attempt and when it failed; the model it keeps is as fresh as the
                // row it was read with (readModelAt), which stays.
                this.dispatch({ type: "ui/workflowView", sessionId, view: outcome.error?.code === "WORKFLOW_NOT_FOUND"
                    ? { readModelAttempt: identity, readModelUnavailable: true, readModelError: null }
                    : { readModelAttempt: identity, readModelError: boundedWorkflowReadError(outcome.error), readModelFailedAt: Date.now() } });
            } else if (own) {
                const readModel = outcome.readModel;
                const shown = (current.readModelRunId ?? null) === identity.runId ? current : null;
                const older = shown !== null && shown.readModel != null && (
                    (identity.afterSeq !== null && Number.isSafeInteger(shown.readModelAfterSeq) && shown.readModelAfterSeq > identity.afterSeq)
                    || (Number(readModel?.definition?.currentRevision) || 0) < (Number(shown.readModel?.definition?.currentRevision) || 0));
                this.dispatch({ type: "ui/workflowView", sessionId, view: older
                    ? { readModelAttempt: identity }
                    : { readModel, readModelRunId: identity.runId, readModelAfterSeq: identity.afterSeq, readModelAttempt: identity,
                        readModelAt: identity.sessionUpdatedAt, readModelError: null, readModelFailedAt: null, readModelUnavailable: false } });
            }
            const identityChanged = !workflowReadAttemptCurrent(current.readModelAttempt, this.workflowReadIdentity(sessionId));
            const again = entry.again || (!own && identityChanged);
            const forceAgain = entry.forceAgain;
            entry.again = false;
            entry.forceAgain = false;
            if (again) await this.ensureWorkflowReadModel(sessionId, { force: forceAgain });
        };
        // Started after the assignment, so a transport that fails at once still clears the in-flight request.
        entry.inFlight = Promise.resolve().then(load);
        return entry.inFlight;
    }

    /**
     * Workflow: read the agent versions that publishing the current revision would lock now (readWorkflow
     * agentVersions; owner decision q1; mock M03) into the view's `agentVersions` ({ revision, phase, value, error }), for
     * the publication review: read when the review opens, and again when the revision it reviews changes or after a
     * failure. Reading locks nothing. Never throws.
     */
    async loadWorkflowAgentVersions(sessionId, { revision = null, force = false } = {}) {
        const state = this.getState();
        if (!sessionId || state.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") return null;
        const current = state.ui.workflowViews?.[sessionId]?.agentVersions;
        if (!force && current && current.revision === revision && current.phase !== "failed") return current;
        const write = entry => {
            this.dispatch({ type: "ui/workflowView", sessionId, view: { agentVersions: entry } });
            return entry;
        };
        write({ revision, phase: "loading", value: null, error: null });
        try {
            const value = await this.transport.readWorkflow(sessionId, { agentVersions: true });
            if (!value || typeof value !== "object" || !Number.isSafeInteger(value.revision)) throw new Error("The answer was not an agent-versions read.");
            return write({ revision: value.revision, phase: "loaded", value, error: null });
        } catch (error) {
            return write({ revision, phase: "failed", value: null, error: error?.message || String(error) });
        }
    }

    /**
     * Workflow: one kept read of a workflow, as the definition revisions, a run's variables and an execution's whole
     * value are read: `{ ...identity, phase, [field], error }` under `key` of the view's `slot` (the `cap` newest kept),
     * loading, then the value `accept` takes from the answer (it throws for an answer that is not the one asked for), or
     * the failure as `describe` words it, and with it what `more` takes from the same answer (fields of its own). Returns
     * { ok, entry } or { ok: false, reason: "failed", error, entry }. Reading changes nothing. Never throws.
     */
    async _readWorkflowKept(sessionId, { slot, key, cap, identity = {}, field, options, accept, describe, more = null }) {
        const write = entry => {
            const reads = { ...(this.getState().ui.workflowViews?.[sessionId]?.[slot] ?? {}) };
            delete reads[key];
            reads[key] = { ...identity, ...entry };
            // Oldest first, except numeric keys, which an object orders by number: the key just written is never dropped.
            const keys = Object.keys(reads);
            for (const old of keys.filter(other => other !== String(key)).slice(0, Math.max(0, keys.length - cap))) delete reads[old];
            this.dispatch({ type: "ui/workflowView", sessionId, view: { [slot]: reads } });
            return reads[key];
        };
        write({ phase: "loading", [field]: null, error: null });
        try {
            const answer = await this.transport.readWorkflow(sessionId, options);
            const value = accept(answer);
            return { ok: true, entry: write({ phase: "loaded", [field]: value, ...(more ? more(answer) : {}), error: null }) };
        } catch (error) {
            return { ok: false, reason: "failed", error, entry: write({ phase: "failed", [field]: null, error: describe(error) }) };
        }
    }

    /**
     * Workflow: read one definition revision's YAML (readWorkflow definitionRevision; owner decision q4: comparing two
     * versions) into the view's `definitionRevisions`, by revision (at most 32, the newest). A revision is never
     * changed once saved, so one read is kept; a failure is read again. Reading changes nothing. Never throws.
     */
    async loadWorkflowDefinitionRevision(sessionId, revision) {
        const state = this.getState();
        if (!sessionId || state.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") return null;
        if (!Number.isSafeInteger(revision) || revision < 1) return null;
        const current = state.ui.workflowViews?.[sessionId]?.definitionRevisions?.[revision];
        if (current && current.phase !== "failed") return current;
        return (await this._readWorkflowKept(sessionId, { slot: "definitionRevisions", key: revision, cap: 32, field: "value",
            options: { definitionRevision: revision }, describe: error => error?.message || String(error),
            accept: value => {
                if (value?.definitionRevision?.revision !== revision) throw new Error(`The answer was not revision ${revision}.`);
                return value;
            } })).entry;
    }

    /**
     * Workflow: an agent step's inputs in the current draft (readWorkflow stepInput; owner decision q6) into the view's
     * `stepInput` ({ state, phase, value, error }), and any earlier proposal for another step dropped. Reading changes
     * nothing. Never throws.
     */
    async loadWorkflowStepInput(sessionId, state) {
        const current = this.getState();
        if (!sessionId || current.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") return null;
        if (typeof state !== "string" || !state) return null;
        // UI-4: each load has a generation; only the latest load of the session writes, so an earlier answer arriving
        // late (for the same step, or from an older revision) never replaces a newer one.
        const load = this._nextWorkflowStepInputLoad(sessionId);
        const write = entry => {
            if (this.workflowStepInputLoads.get(sessionId) !== load) return entry;
            if (this.getState().ui.workflowViews?.[sessionId]?.stepInput?.state !== state && entry.phase !== "loading") return entry;
            this.dispatch({ type: "ui/workflowView", sessionId, view: { stepInput: entry } });
            return entry;
        };
        this._nextWorkflowStepInputPreparation(sessionId);
        this.dispatch({ type: "ui/workflowView", sessionId, view: { stepInput: { state, phase: "loading", value: null, error: null }, stepInputPreview: null } });
        try {
            const answer = await this.transport.readWorkflow(sessionId, { stepInput: { state } });
            if (answer?.stepInput?.state !== state) throw new Error(`The answer was not for step '${state}'.`);
            return write({ state, phase: "loaded", value: answer.stepInput, error: null });
        } catch (error) {
            return write({ state, phase: "failed", value: null, error: error?.message || String(error) });
        }
    }

    /** Workflow (UI-4): start a new load of a session's step inputs, or none; an answer for an earlier load is dropped. */
    _nextWorkflowStepInputLoad(sessionId) {
        if (!this.workflowStepInputLoads) this.workflowStepInputLoads = new Map();
        const load = (this.workflowStepInputLoads.get(sessionId) ?? 0) + 1;
        this.workflowStepInputLoads.set(sessionId, load);
        return load;
    }

    /**
     * Workflow (owner decision q6): start a new preparation of a change to a session's step inputs, or none. An answer
     * for an earlier one is then dropped, as the person changed the fields, chose another step or read the step again.
     */
    _nextWorkflowStepInputPreparation(sessionId) {
        if (!this.workflowStepInputPreparations) this.workflowStepInputPreparations = new Map();
        const preparation = (this.workflowStepInputPreparations.get(sessionId) ?? 0) + 1;
        this.workflowStepInputPreparations.set(sessionId, preparation);
        return preparation;
    }

    /**
     * Workflow: prepare a change to an agent step's inputs (owner decision q6): the draft's YAML with only that step's
     * input mapping changed, as the server writes it (readWorkflow stepInput with `input`), into the view's
     * `stepInputPreview` ({ state, revision, key, phase, value: { yaml, changed, valid, diagnostics }, error }; `key` is
     * the mapping it was prepared from, workflowStepInputKey). Only the latest preparation's answer is kept. Nothing is
     * saved. Never throws.
     */
    async previewWorkflowStepInput(sessionId, state, input) {
        const loaded = this.getState().ui.workflowViews?.[sessionId]?.stepInput;
        if (!loaded || loaded.state !== state || loaded.phase !== "loaded" || typeof this.transport?.readWorkflow !== "function") return null;
        const revision = loaded.value?.revision ?? null;
        const key = workflowStepInputKey(input);
        const preparation = this._nextWorkflowStepInputPreparation(sessionId);
        const write = entry => {
            if (this.workflowStepInputPreparations.get(sessionId) !== preparation
                || this.getState().ui.workflowViews?.[sessionId]?.stepInput?.state !== state) return entry;
            this.dispatch({ type: "ui/workflowView", sessionId, view: { stepInputPreview: entry } });
            return entry;
        };
        write({ state, revision, key, phase: "loading", value: null, error: null });
        try {
            const answer = await this.transport.readWorkflow(sessionId, { stepInput: { state, input } });
            const proposed = answer?.stepInput?.proposed;
            if (answer?.stepInput?.state !== state || typeof proposed?.yaml !== "string") throw new Error("The answer held no proposed YAML.");
            return write({ state, revision: answer.stepInput.revision ?? revision, key, phase: "loaded", value: proposed, error: null });
        } catch (error) {
            return write({ state, revision, key, phase: "failed", value: null, error: error?.message || String(error) });
        }
    }

    /**
     * Workflow: drop the prepared change to a step's inputs (owner decision q6), and any answer still on its way: the
     * person changed or added a field, so it no longer says what is shown. Nothing is sent.
     */
    forgetWorkflowStepInputPreview(sessionId) {
        if (!sessionId) return;
        this._nextWorkflowStepInputPreparation(sessionId);
        if (this.getState().ui.workflowViews?.[sessionId]?.stepInputPreview) {
            this.dispatch({ type: "ui/workflowView", sessionId, view: { stepInputPreview: null } });
        }
    }

    /**
     * Workflow: save the prepared change to an agent step's inputs (owner decision q6) as a new draft revision: the
     * same replace_definition as the draft editor, at the revision the change was prepared on, so a draft changed meanwhile
     * is refused, never overwritten. `shown` names the step and the mapping the editor shows now: only a change prepared
     * from exactly that is saved. Accepted: the editor reads the step again on the new revision. Never throws.
     */
    async saveWorkflowStepInput(sessionId, shown = {}) {
        const view = this.getState().ui.workflowViews?.[sessionId];
        const preview = view?.stepInputPreview;
        if (!preview || preview.phase !== "loaded" || preview.value?.changed !== true || !Number.isSafeInteger(preview.revision)
            || preview.state !== shown?.state || preview.key === null || preview.key !== workflowStepInputKey(shown?.input)) {
            return { ok: false, reason: "invalid" };
        }
        const result = await this.sendWorkflowRunCommand(sessionId, { operation: "replace_definition", expectedRevision: preview.revision,
            yaml: preview.value.yaml });
        if (result.ok && Number.isSafeInteger(result.receipt?.revision)) {
            this.dispatch({ type: "ui/status", text: `Saved the inputs of step '${preview.state}' as revision ${result.receipt.revision}` });
            await this.loadWorkflowStepInput(sessionId, preview.state);
        }
        return result;
    }

    /** Workflow: close the step-input editor (owner decision q6); nothing is sent. */
    closeWorkflowStepInput(sessionId) {
        if (!sessionId || this.getState().sessions.byId[sessionId]?.sessionKind !== "workflow") return;
        this._nextWorkflowStepInputPreparation(sessionId);
        // A load still on its way is dropped too (UI-4).
        this._nextWorkflowStepInputLoad(sessionId);
        this.dispatch({ type: "ui/workflowView", sessionId, view: { stepInput: null, stepInputPreview: null } });
    }

    /**
     * Workflow: read one kept revision of a run's variables (readWorkflow with its run and kvRevision: design 02 open
     * KV; mock M15) into the view's `kvRevisions`, by run and revision (workflowKvRevisionKey; the six read last are
     * kept), for exactly that run; an answer for another run or revision is refused. A failure is recorded with its error.
     * Reading changes nothing. Never throws.
     */
    async loadWorkflowKvRevision(sessionId, { runId = null, revision = null } = {}) {
        const state = this.getState();
        if (!sessionId || state.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") {
            return { ok: false, reason: "unsupported" };
        }
        if (typeof runId !== "string" || !runId || !Number.isSafeInteger(revision) || revision < 1) return { ok: false, reason: "invalid" };
        const { entry, ...result } = await this._readWorkflowKept(sessionId, { slot: "kvRevisions", key: workflowKvRevisionKey(runId, revision), cap: 6,
            identity: { runId, revision }, field: "kv", options: { runId, kvRevision: revision }, describe: boundedWorkflowReadError,
            accept: read => {
                if (read?.runId !== runId || read?.kv?.revision !== revision || !Array.isArray(read.kv.entries)) {
                    throw new Error(`The read did not answer with revision ${revision} of run ${runId}'s variables.`);
                }
                return read.kv;
            } });
        return result;
    }

    /**
     * Workflow: compare two revisions of a run's variables (mock M15 "Compare snapshots"): records the comparison in
     * the view (`kvCompare`: { runId, from, to }) and reads both revisions (loadWorkflowKvRevision). Never throws.
     */
    async compareWorkflowKvRevisions(sessionId, { runId = null, from = null, to = null } = {}) {
        if (typeof runId !== "string" || !runId || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < 1) {
            return { ok: false, reason: "invalid" };
        }
        if (this.getState().sessions.byId[sessionId]?.sessionKind !== "workflow") return { ok: false, reason: "unsupported" };
        this.dispatch({ type: "ui/workflowView", sessionId, view: { kvCompare: { runId, from, to } } });
        const reads = await Promise.all([...new Set([from, to])].map(revision => this.loadWorkflowKvRevision(sessionId, { runId, revision })));
        return reads.every(read => read.ok) ? { ok: true } : { ok: false, reason: "failed" };
    }

    /** Discard any read model response still in flight for a session (a newer request, or none, will be applied). */
    invalidateWorkflowReadModel(sessionId) {
        const entry = this.workflowReadModels?.get(sessionId);
        if (entry) entry.generation += 1;
    }

    /**
     * Workflow: read the next, older page of each section of the shown run's history (readWorkflow with the section's
     * cursor, for that run: design 04 read_workflow "Bounded history pagination"; R01 history) into the view's
     * `olderHistory` ({ runId, sections: { [section]: { items, nextCursor } }, loading, error }), which the projection
     * joins to that run's own read model only (workflowRunRows). The first read keeps the read model's own pages as
     * where the older pages continue from, so a newer read model never leaves a gap between them; later reads continue
     * from the last older page. A section whose oldest row is loaded is not read again. `restart` reads from the read
     * model's cursors again and discards what was loaded (after loaded rows changed: staleOlder). A read whose answer is
     * not the page of that run and section is refused. A failure keeps what was loaded and records its error. One read
     * per session at a time; a newer read (another run, or a restart) discards an older one's answer. Reading changes
     * nothing. Never throws.
     */
    async loadOlderWorkflowHistory(sessionId, { restart = false, continueOlder = false } = {}) {
        const state = this.getState();
        if (!sessionId || state.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") {
            return { ok: false, reason: "unsupported" };
        }
        const view = state.ui.workflowViews?.[sessionId] || {};
        const run = workflowReadModelView(view).readModel?.run;
        if (!run || typeof run !== "object" || typeof run.runId !== "string" || !run.runId) {
            this.dispatch({ type: "ui/status", text: "No run of this workflow is shown, so it has no older history to read" });
            return { ok: false, reason: "no run" };
        }
        const previous = !restart && view.olderHistory?.runId === run.runId ? view.olderHistory : null;
        // Review ux-tester-fixes round 3 (A): a read of this run's older history already under way is joined (its answer is
        // this one's), never answered "pending" for a caller to poll.
        if (previous?.loading) {
            const flight = this.workflowOlderHistoryFlights?.get(sessionId);
            return flight && flight.runId === run.runId ? flight.promise : { ok: false, reason: "pending" };
        }
        // UXP-TL-04 (`continueOlder`, the timeline's Step back): the next page older than the oldest loaded, even when the run's
        // newest page has moved on since (the timeline keeps what it read; the read view leaves an older page out until it
        // joins again).
        const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
        const continuing = continueOlder && previous && plain(previous.sections);
        // The loaded older pages that still join the read model's page, else the page itself (workflowOlderStart): the next
        // older page always follows rows already read, never leaving a gap after newer rows arrived.
        const start = { runId: run.runId, sections: continuing ? previous.sections : workflowOlderStart(run, previous) };
        const history = continuing
            ? { next: Object.fromEntries(Object.entries(previous.sections).flatMap(([section, loaded]) =>
                (plain(loaded?.nextCursor) ? [[section, loaded.nextCursor]] : []))) }
            : workflowRunHistory(run, start);
        history.more = Object.keys(history.next).length > 0;
        if (!history.more) {
            // Review 19:10Z (D-W10): a status line names no run id.
            this.dispatch({ type: "ui/status", text: "Every visit is loaded" });
            return { ok: false, reason: "none" };
        }
        if (!this.workflowOlderHistoryReads) this.workflowOlderHistoryReads = new Map();
        const generation = (this.workflowOlderHistoryReads.get(sessionId) ?? 0) + 1;
        this.workflowOlderHistoryReads.set(sessionId, generation);
        if (!this.workflowOlderHistoryFlights) this.workflowOlderHistoryFlights = new Map();
        const promise = this.readOlderWorkflowHistoryPages(sessionId, run, start, history, generation);
        this.workflowOlderHistoryFlights.set(sessionId, { runId: run.runId, generation, promise });
        try {
            return await promise;
        } finally {
            if (this.workflowOlderHistoryFlights.get(sessionId)?.generation === generation) this.workflowOlderHistoryFlights.delete(sessionId);
        }
    }

    /** The pages of one read of a run's older history (loadOlderWorkflowHistory), its generation; never throws. */
    async readOlderWorkflowHistoryPages(sessionId, run, start, history, generation) {
        const sections = { ...start.sections };
        this.dispatch({ type: "ui/workflowView", sessionId, view: { olderHistory: { runId: run.runId, sections, loading: true, error: null } } });
        let error = null;
        let rows = 0;
        for (const [section, cursor] of Object.entries(history.next)) {
            try {
                const page = await this.transport.readWorkflow(sessionId, { runId: run.runId, cursor });
                if (!page || typeof page !== "object" || page.runId !== run.runId || page.section !== section || !Array.isArray(page.items)) {
                    throw new Error(`The read did not answer with the ${section} page of run ${run.runId}.`);
                }
                const items = page.items.filter(item => item !== null && typeof item === "object" && !Array.isArray(item));
                const nextCursor = page.nextCursor && typeof page.nextCursor === "object" && !Array.isArray(page.nextCursor) ? page.nextCursor : null;
                sections[section] = { items: [...items, ...(sections[section]?.items ?? [])], nextCursor };
                rows += items.length;
            } catch (failure) {
                error = boundedWorkflowReadError(failure);
                break;
            }
        }
        // A newer read (another run, or a restart) began meanwhile: its answer is the one kept.
        if (this.workflowOlderHistoryReads.get(sessionId) !== generation) return { ok: false, reason: "discarded" };
        this.dispatch({ type: "ui/workflowView", sessionId, view: { olderHistory: { runId: run.runId, sections, loading: false, error } } });
        this.dispatch({ type: "ui/status", text: error ? `Older visits not read: ${error}`
            : `Read ${rows} older row${rows === 1 ? "" : "s"}` });
        return error ? { ok: false, reason: "failed", error } : { ok: true, rows };
    }

    /**
     * Workflow: read one execution's whole output or error, and its whole input (`input`, beside `result`: owner
     * 2026-11-20, a visit's input in its details), (readWorkflow with its run and execution id: design 04
     * read_workflow; mock M10 "Inspect typed output"; D07, at most 256 KiB) into the view's `executionValues`, by run
     * and execution (workflowExecutionValueKey; the four read last are kept). It is read for exactly that run, never
     * the live run in its place, and an answer for another execution or run is refused. A failure is recorded with its
     * error; reading it again retries. Reading changes nothing. Never throws.
     */
    async loadWorkflowExecutionValue(sessionId, { runId = null, executionId = null } = {}) {
        const state = this.getState();
        if (!sessionId || state.sessions.byId[sessionId]?.sessionKind !== "workflow" || typeof this.transport?.readWorkflow !== "function") {
            return { ok: false, reason: "unsupported" };
        }
        if (typeof runId !== "string" || !runId || typeof executionId !== "string" || !executionId) return { ok: false, reason: "invalid" };
        const key = workflowExecutionValueKey(runId, executionId);
        if (state.ui.workflowViews?.[sessionId]?.executionValues?.[key]?.phase === "loading") return { ok: false, reason: "pending" };
        const { entry, ...result } = await this._readWorkflowKept(sessionId, { slot: "executionValues", key, cap: 4, identity: { runId, executionId },
            field: "result", options: { runId, executionId }, describe: boundedWorkflowReadError,
            accept: read => {
                const execution = read?.execution;
                if (!execution || typeof execution !== "object" || read.runId !== runId || execution.nodeExecutionId !== executionId) {
                    throw new Error(`The read did not answer with execution ${executionId} of run ${runId}.`);
                }
                return execution.result && typeof execution.result === "object" ? execution.result : null;
            },
            more: read => ({ input: read.execution.input && typeof read.execution.input === "object" && !Array.isArray(read.execution.input)
                ? read.execution.input : null }) });
        return result;
    }

    /**
     * Workflow (INACTIVE unless the deployment takes a person's workflow
     * commands): a person's workflow command, sent as an updateWorkflow
     * command through the transport (POST /sessions/:id/workflow/commands,
     * session:manage). A run command names run `runId`, the run the workflow
     * view shows, so it never lands on another run: a run control (pause,
     * resume, stop or cancel) or a variables update (set_vars: `set` and
     * `delete`, at `expectedKvRevision`, the KV revision the person saw). A
     * definition command names no run: publish (`expectedRevision` and the
     * exact `definitionHash` shown), publish_and_start (the same, with
     * `inputs` and optional `vars`) or start (the published `definitionHash`,
     * `inputs`, optional `vars`). Stop, cancel and an update that removes
     * variables open the confirm dialog first. One
     * command per session at a time: the view records it as `runCommand` ({
     * operation, runId, operationId, args, phase, message, code }). Accepted:
     * the record is cleared, the status line says what was accepted, and the
     * read model is read again at once. Refused (a 4xx answer, or 501):
     * "failed", with the reason; a conflict with the workflow's state (409:
     * the run moved on, the variables changed) also reads the workflow again,
     * so the view shows what the server saw. Anything else is "unconfirmed":
     * sending the same command for the same run again
     * (retryWorkflowRunCommand) reuses its operation id, so the server
     * answers with the first command's receipt instead of applying it twice.
     * The server decides every command; nothing here grants one. Never
     * throws.
     */
    async sendWorkflowRunCommand(sessionId, { operation, runId, confirmed = false, ...input } = {}) {
        const checked = workflowRunCommandArgs(operation, input);
        const namesRun = workflowCommandNamesRun(operation);
        if (!checked.ok || (namesRun && (typeof runId !== "string" || !runId))) return { ok: false, reason: "invalid" };
        const args = checked.args;
        const run = namesRun ? runId : null;
        const state = this.getState();
        if (state.sessions.byId[sessionId]?.sessionKind !== "workflow") return { ok: false, reason: "not a workflow" };
        if (typeof this.transport?.updateWorkflow !== "function") {
            this.dispatch({ type: "ui/status", text: "This connection cannot send workflow commands." });
            return { ok: false, reason: "unsupported" };
        }
        const previous = state.ui.workflowViews?.[sessionId]?.runCommand || null;
        if (previous?.phase === "pending") return { ok: false, reason: "pending" };
        const confirm = confirmed ? null : workflowRunCommandConfirm(operation, run, args);
        if (confirm) {
            this.dispatch({ type: "ui/modal", modal: { type: "confirm", ...confirm, action: "workflowRunCommand",
                workflowRunCommand: { sessionId, operation, runId: run, ...(args ?? {}) }, previousFocus: state.ui.focusRegion } });
            return { ok: false, reason: "confirming" };
        }
        const same = previous?.phase === "unconfirmed" && previous.operation === operation && (previous.runId ?? null) === run
            && JSON.stringify(previous.args ?? null) === JSON.stringify(args) && typeof previous.operationId === "string";
        const operationId = same ? previous.operationId : `ui-${operation}-${this._newTurnControlRequestId()}`;
        const record = { operation, runId: run, operationId, args };
        this.dispatch({ type: "ui/workflowView", sessionId, view: { runCommand: { ...record, phase: "pending", message: null, code: null } } });
        try {
            const receipt = await this.transport.updateWorkflow(sessionId, workflowRunCommandWire(operation, run, operationId, args));
            this.dispatch({ type: "ui/workflowView", sessionId, view: { runCommand: null } });
            this.dispatch({ type: "ui/status", text: workflowRunCommandAccepted(operation, run, receipt, args) });
            this.ensureWorkflowReadModel(sessionId, { force: true }).catch(() => {});
            return { ok: true, receipt };
        } catch (error) {
            const failure = workflowRunCommandFailure(error);
            this.dispatch({ type: "ui/workflowView", sessionId, view: { runCommand: { ...record, ...failure } } });
            if (failure.phase === "failed" && Number(error?.status) === 409) this.ensureWorkflowReadModel(sessionId, { force: true }).catch(() => {});
            return { ok: false, reason: failure.phase, error };
        }
    }

    /** Send the view's unconfirmed run command again: the same command, with the same operation id. */
    async retryWorkflowRunCommand(sessionId) {
        const command = this.getState().ui.workflowViews?.[sessionId]?.runCommand;
        if (!command || command.phase !== "unconfirmed") return { ok: false, reason: "nothing to retry" };
        return this.sendWorkflowRunCommand(sessionId, { operation: command.operation, runId: command.runId, confirmed: true, ...(command.args ?? {}) });
    }

    /** Clear the workflow view's notice about its last run command (nothing is sent or undone). */
    dismissWorkflowRunCommand(sessionId) {
        const command = this.getState().ui.workflowViews?.[sessionId]?.runCommand;
        if (!command || command.phase === "pending") return;
        this.dispatch({ type: "ui/workflowView", sessionId, view: { runCommand: null } });
    }

    /** Ask the workflow's parent agent by enqueueing a user message into the parent session. Never throws. */
    async askWorkflowParent(sessionId, text) {
        const state = this.getState();
        if (state.sessions.byId[sessionId]?.sessionKind !== "workflow") return { ok: false, reason: "not a workflow" };
        const parentSessionId = workflowParentSessionId(state.sessions.byId, sessionId);
        const refuse = reason => {
            this.dispatch({ type: "ui/status", text: reason });
            return { ok: false, reason };
        };
        if (!parentSessionId) return refuse("This workflow has no parent agent to ask.");
        if (typeof text !== "string" || !text.trim()) return refuse("There is nothing to send to the parent agent.");
        if (typeof this.transport?.sendMessage !== "function") return refuse("This connection cannot send messages.");
        const inputNote = selectWorkflowInputNote(state, parentSessionId);
        if (inputNote) return refuse(inputNote);
        try {
            await this.transport.sendMessage(parentSessionId, text, { enqueueOnly: true });
        } catch (error) {
            return refuse(`The message to the parent agent was not sent: ${error?.message || String(error)}`);
        }
        this.syncSessionEvents(parentSessionId).catch(() => {});
        this.dispatch({ type: "ui/status", text: workflowAskParentSent(parentSessionId) });
        return { ok: true, parentSessionId };
    }

    /**
     * Workflow Simplified, Run again (W8; owner feedback 2026-11-06): ask the session of the session that owns workflow child
     * `sessionId` to start another Workflow from its definition, as an ordinary message (workflowStartAnotherText): the
     * same YAML spawned again, no key or a new one, never renamed. The new child has the same name, so it is listed under
     * the same definition (O5). The person's own draft in the composer is not touched. `inputs` and `vars` are JSON
     * objects or undefined. Never throws.
     */
    async startAnotherWorkflow(sessionId, { inputs = undefined, vars = undefined, noInputs = false } = {}) {
        const state = this.getState();
        const byId = state.sessions.byId;
        const session = byId[sessionId] ?? null;
        const views = state.ui.workflowViews || {};
        const ownerId = workflowOwnerId(session);
        const name = workflowDefinitionName(session, views[sessionId] ?? null);
        const definition = ownerId ? workflowDefinitionsOf(byId, ownerId, views).find(item => item.name === name) ?? null : null;
        const model = workflowChildModel(views[sessionId] ?? null);
        const nextNumber = (definition?.workflows.length ?? 0) + 1;
        const text = workflowStartAnotherText({ name, version: model?.definition?.semver ?? null, fromSessionId: sessionId,
            fromNumber: workflowNumberOf(byId, sessionId, views), nextNumber, inputs, vars, noInputs: noInputs === true });
        const result = await this.askWorkflowParent(sessionId, text);
        if (result.ok) this.dispatch({ type: "ui/status", text: `Asked the session to start ${name} #${nextNumber}.` });
        return result;
    }

    /**
     * Stage 2.1b: read a session's Workflow Definitions (listSessionWorkflowDefinitions; deleted ones too, so a finished
     * Workflow of a deleted definition stays reachable) into ui.sessionDefinitions[ownerId] ({ items, at, error, unsupported }).
     * One read at a time per session; an ask while one is in flight reads once more after it. A connection without the
     * operation, or an answer that is not a list, leaves the tab on the stage 1 grouping (`unsupported`); a failure keeps
     * the last list and says why. Never throws.
     */
    async ensureSessionWorkflowDefinitions(ownerId, _options = {}) {
        if (!ownerId) return null;
        const session = this.getState().sessions.byId[ownerId];
        if (!session || session.isGroup || session.sessionKind === "workflow") return null;
        if (typeof this.transport?.listSessionWorkflowDefinitions !== "function") {
            this.dispatch({ type: "ui/sessionDefinitions", ownerId, patch: { unsupported: true } });
            return null;
        }
        if (!this._sessionDefinitionLists) this._sessionDefinitionLists = new Map();
        const entry = this._sessionDefinitionLists.get(ownerId) || { inFlight: null, again: false };
        this._sessionDefinitionLists.set(ownerId, entry);
        if (entry.inFlight) {
            entry.again = true;
            return entry.inFlight;
        }
        const load = async () => {
            let patch;
            try {
                const items = await this.transport.listSessionWorkflowDefinitions(ownerId, { includeDeleted: true });
                patch = Array.isArray(items) ? { items, at: Date.now(), error: null, unsupported: false } : { unsupported: true, error: null, at: Date.now() };
            } catch (error) {
                patch = { error: String(error?.message || error || "The definitions could not be read."), failedAt: Date.now() };
            }
            entry.inFlight = null;
            this.dispatch({ type: "ui/sessionDefinitions", ownerId, patch });
            if (entry.again) {
                entry.again = false;
                await this.ensureSessionWorkflowDefinitions(ownerId, { force: true });
            }
            return this.getState().ui.sessionDefinitions?.[ownerId] ?? null;
        };
        entry.inFlight = Promise.resolve().then(load);
        return entry.inFlight;
    }

    /**
     * Stage 2.1b: read one revision of a session's definition (its YAML when this caller may change it, its diagnostics, its
     * graph, and whether this caller may save, start and delete) into ui.sessionDefinitionReads[ownerId]. A revision never
     * changes once saved, so a read that succeeded is kept; one that failed is read again when asked. Never throws.
     */
    async readSessionWorkflowRevision(ownerId, definitionId, revision, { force = false } = {}) {
        if (!ownerId || !definitionId || !Number.isSafeInteger(revision) || revision < 1) return null;
        if (typeof this.transport?.readSessionWorkflowDefinition !== "function") return null;
        const key = sessionDefinitionReadKey(definitionId, revision);
        const current = this.getState().ui.sessionDefinitionReads?.[ownerId]?.[key] ?? null;
        if (!force && current && (current.phase === "ready" || current.phase === "loading")) return current;
        this.dispatch({ type: "ui/sessionDefinitionRead", ownerId, key, entry: { phase: "loading", value: current?.value ?? null, error: null } });
        let entry;
        try {
            const value = await this.transport.readSessionWorkflowDefinition(ownerId, { definitionId, revision });
            entry = value && typeof value === "object" && value.revision && typeof value.revision === "object"
                ? { phase: "ready", value, error: null } : { phase: "failed", value: null, error: "The revision's data has an unknown format." };
        } catch (error) {
            entry = { phase: "failed", value: null, error: String(error?.message || error || "The revision could not be read.").slice(0, 500) };
        }
        this.dispatch({ type: "ui/sessionDefinitionRead", ownerId, key, entry });
        return entry;
    }

    /**
     * One operation id per intent (stage 2.1b): a request sent again after no answer came reuses its id, so the server
     * answers with the first receipt instead of doing it twice; an answered one (done or refused) frees it.
     */
    _sessionDefinitionOperation(kind, ownerId, request) {
        if (!this._sessionDefinitionOperations) this._sessionDefinitionOperations = new Map();
        const key = `${kind}:${ownerId}:${JSON.stringify(request)}`;
        let id = this._sessionDefinitionOperations.get(key);
        if (!id) this._sessionDefinitionOperations.set(key, id = `ui-${kind}-${this._newTurnControlRequestId()}`);
        return { key, id };
    }

    async _sendSessionDefinitionOperation(kind, ownerId, request, send) {
        const methods = { save: "saveSessionWorkflowDefinition", start: "startSessionWorkflowDefinition", delete: "deleteSessionWorkflowDefinition",
            // Stage 2.3: Make a copy, and a package's newer version for the next Workflow.
            copy: "copySessionWorkflowDefinition", update: "updateSessionWorkflowPackage" };
        if (!ownerId || typeof this.transport?.[methods[kind]] !== "function") {
            return { ok: false, phase: "failed", code: null, stale: null, message: "This connection cannot change Workflow Definitions." };
        }
        const operation = this._sessionDefinitionOperation(kind, ownerId, request);
        try {
            const receipt = await send(operation.id);
            this._sessionDefinitionOperations.delete(operation.key);
            return { ok: true, receipt };
        } catch (error) {
            const failure = sessionDefinitionFailure(error);
            if (failure.phase !== "unconfirmed") this._sessionDefinitionOperations.delete(operation.key);
            return { ok: false, ...failure, error };
        } finally {
            // The list is read again before the answer is returned, so what a caller shows next is the server's.
            await this.ensureSessionWorkflowDefinitions(ownerId, { force: true }).catch(() => {});
        }
    }

    /**
     * Stage 2.1b (E2-1..E2-5): a person saves the YAML as the next revision of a session's definition, based on the revision
     * they edited (`definitionId`, `expectedRevision`; neither for a first save of `name`). A newer revision saved
     * meanwhile refuses it, in words that say who saved it and when (REVISION_STALE: `stale` is that revision). A revision
     * with errors is saved with them. { ok, receipt } or { ok: false, phase, code, message, stale }. Never throws.
     */
    async saveSessionWorkflowDefinition(ownerId, { definitionId = null, name, yaml, expectedRevision = null } = {}) {
        const request = { name, yaml, definitionId: definitionId ?? null, expectedRevision: Number.isSafeInteger(expectedRevision) ? expectedRevision : null };
        const result = await this._sendSessionDefinitionOperation("save", ownerId, request,
            operationId => this.transport.saveSessionWorkflowDefinition(ownerId, { ...request, operationId }));
        if (result.ok) {
            const receipt = result.receipt ?? {};
            this.dispatch({ type: "ui/status", text: `Saved ${receipt.name ?? name} revision ${receipt.revision ?? "?"}`
                + `${receipt.valid === false ? ": it has errors, so it cannot start until they are fixed" : ""}.` });
        }
        return result;
    }

    /**
     * Stage 2.1b (Q10): a person starts a new Workflow from a revision of a session's definition; Run again (`runAgainOf`)
     * starts the revision of the Workflow it repeats. A new run may carry eligible per-node model overrides. { ok, receipt:
     * { workflowId, revision, … } } or a failure as
     * saveSessionWorkflowDefinition's. The new Workflow's row is read at once. Never throws.
     */
    async startSessionWorkflowDefinition(ownerId, { definitionId, revision = null, runAgainOf = null, inputs = {}, vars = null,
        agentModels = null, decisionModels = null } = {}) {
        const request = { definitionId, revision: Number.isSafeInteger(revision) ? revision : null, runAgainOf: runAgainOf ?? null,
            inputs: inputs ?? {}, vars: vars ?? null,
            ...(agentModels ? { agentModels } : {}), ...(decisionModels ? { decisionModels } : {}) };
        const result = await this._sendSessionDefinitionOperation("start", ownerId, request,
            operationId => this.transport.startSessionWorkflowDefinition(ownerId, { ...request, operationId }));
        if (result.ok) {
            const receipt = result.receipt ?? {};
            this.dispatch({ type: "ui/status", text: `Started ${receipt.name ?? "the Workflow"} from revision ${receipt.revision ?? "?"}.` });
            this.refreshSessions?.().catch?.(() => {});
        }
        return result;
    }

    /**
     * Phase 3 I7 (design §7.2): the plan of a re-run of ended Workflow `sessionId` from one of its visits, as Start would make
     * it now (readWorkflow's rerunPlan). M6: it names a visit, mode, revision and, in supply, an outcome; never an output.
     * { ok, plan } or { ok: false, phase, code, message }. Never throws.
     */
    async readWorkflowRerunPlan(sessionId, query = {}) {
        if (!sessionId || typeof this.transport?.readWorkflow !== "function") {
            return { ok: false, phase: "failed", code: null, message: "This connection cannot read a re-run plan." };
        }
        try {
            const read = await this.transport.readWorkflow(sessionId, { rerunPlan: workflowRerunPlanQuery(query) });
            const plan = read?.rerunPlan;
            if (!plan || typeof plan !== "object" || !plan.from || typeof plan.from !== "object" || !plan.revision || typeof plan.revision !== "object") {
                return { ok: false, phase: "failed", code: null, message: "The re-run plan has an unknown format." };
            }
            return { ok: true, plan };
        } catch (error) {
            return { ok: false, ...workflowRunCommandFailure(error) };
        }
    }

    /**
     * Phase 3 I7: a person's Start of a re-run (`request`: workflowRerunStartRequest's { definitionId, revision, operationId,
     * rerunFrom }). The sheet owns the operation id (N5): the same request again is answered with the first receipt. A refused
     * supplied output's problems come back as `problems` (Start's 422 RERUN_SUPPLIED_RESULT_INVALID). { ok, receipt } or { ok:
     * false, phase, code, message, problems }. The session's definitions are read again. Never throws.
     */
    async startWorkflowRerun(ownerId, request) {
        if (!ownerId || typeof this.transport?.startSessionWorkflowDefinition !== "function") {
            return { ok: false, phase: "failed", code: null, message: "This connection cannot start a Workflow.", problems: [] };
        }
        if (!request?.rerunFrom || typeof request.operationId !== "string" || !request.operationId) {
            return { ok: false, phase: "failed", code: null, message: "A re-run needs its source and an operation id.", problems: [] };
        }
        try {
            const receipt = await this.transport.startSessionWorkflowDefinition(ownerId, request);
            this.dispatch({ type: "ui/status", text: `Started ${receipt?.name ?? "the Workflow"} again from ${request.rerunFrom.mode === "supply" ? "a supplied step" : "a step"}.` });
            this.refreshSessions?.().catch?.(() => {});
            return { ok: true, receipt };
        } catch (error) {
            return { ok: false, ...sessionDefinitionFailure(error), problems: workflowRerunStartProblems(error), error };
        } finally {
            await this.ensureSessionWorkflowDefinitions(ownerId, { force: true }).catch(() => {});
        }
    }

    /**
     * Stage 2.3 (E2-7, P5): a person's Make a copy of a package's locked definition: its revision (default the newest) is
     * saved as the session's own, editable definition at revision 1, named as its YAML names it. { ok, receipt } or a failure
     * as saveSessionWorkflowDefinition's. Never throws.
     */
    async copySessionWorkflowDefinition(ownerId, { definitionId, revision = null } = {}) {
        const request = { definitionId, revision: Number.isSafeInteger(revision) ? revision : null };
        const result = await this._sendSessionDefinitionOperation("copy", ownerId, request,
            operationId => this.transport.copySessionWorkflowDefinition(ownerId, { ...request, operationId }));
        if (result.ok) {
            this.dispatch({ type: "ui/status", text: `Made ${result.receipt?.name ?? "a copy"}, an editable copy at revision ${result.receipt?.revision ?? 1}. The session is told on its next turn.` });
        }
        return result;
    }

    /**
     * Stage 2.3 (P6): a person takes the package's newer version of a locked definition for the next Workflow; it becomes
     * the definition's next revision, and a running Workflow keeps its own. Never throws.
     */
    async updateSessionWorkflowPackage(ownerId, { definitionId } = {}) {
        const request = { definitionId };
        const result = await this._sendSessionDefinitionOperation("update", ownerId, request,
            operationId => this.transport.updateSessionWorkflowPackage(ownerId, { ...request, operationId }));
        if (result.ok) {
            this.dispatch({ type: "ui/status", text: `The next Workflow of ${result.receipt?.name ?? "it"} starts version ${result.receipt?.package?.semver ?? "the newer one"}.` });
        }
        return result;
    }

    /** Stage 2.1b (Q8, R6): a person deletes a session's definition; refused while one of its Workflows runs. Never throws. */
    async deleteSessionWorkflowDefinition(ownerId, { definitionId } = {}) {
        const request = { definitionId };
        const result = await this._sendSessionDefinitionOperation("delete", ownerId, request,
            operationId => this.transport.deleteSessionWorkflowDefinition(ownerId, { ...request, operationId }));
        if (result.ok) this.dispatch({ type: "ui/status", text: `Deleted ${result.receipt?.name ?? "the definition"}. Its finished Workflows keep their copies.` });
        return result;
    }

    /**
     * Workflow: ask the workflow's parent agent about one visit of a step of the run the view shows (owner decision
     * q16; mocks M22 "Send findings", M23 "Request scoped rework", M24 "Ask parent for approval"): `kind` findings,
     * rework or approval, with the person's note (workflowStepQuestion's message, sent by askWorkflowParent). The
     * visit is `executionId`, else the step's latest. Never throws.
     */
    async askParentAboutStep(sessionId, { stateId = null, executionId = null, kind = null, note = "" } = {}) {
        const projection = workflowViewProjectionFor(this.getState(), sessionId);
        const flow = projection.flow;
        const node = flow?.bound ? flow.nodes.find(item => item.id === stateId) ?? null : null;
        const execution = node ? (executionId ? (node.executions ?? []).find(item => item?.id === executionId) ?? null : node.current) : null;
        const refuse = reason => {
            this.dispatch({ type: "ui/status", text: reason });
            return { ok: false, reason };
        };
        if (!execution) return refuse(`Step '${stateId}' has no visit in the shown run to ask about.`);
        const text = workflowStepQuestion({ workflowName: projection.name, workflowSessionId: sessionId, runId: flow.runId, stateId, execution, kind, note });
        if (!text) return refuse("Choose what to ask: findings, rework or approval.");
        return this.askWorkflowParent(sessionId, text);
    }

    /**
     * Workflow: ask the workflow's parent agent about one held call of the test run the view shows (owner decision
     * q12; mock M18), with the answer a person suggests (`response`, as workflowTestResponseDraft drafts it; null for
     * none): workflowHeldCallQuestion's message, sent by askWorkflowParent. Only a held call of exactly that run, as
     * the view's read shows it. Never throws.
     */
    async askParentAboutHeldCall(sessionId, { runId = null, interceptionId = null, response = null, note = "" } = {}) {
        const projection = workflowViewProjectionFor(this.getState(), sessionId);
        const run = projection.runReadModel?.run ?? null;
        const call = run && run.runId === runId
            ? workflowRunRows(run).interceptions.find(item => item?.interceptionId === interceptionId) ?? null : null;
        if (!call) {
            const reason = `Call ${interceptionId} is not one of the shown test run's calls, so nothing was sent.`;
            this.dispatch({ type: "ui/status", text: reason });
            return { ok: false, reason };
        }
        return this.askWorkflowParent(sessionId, workflowHeldCallQuestion({ workflowName: projection.name, workflowSessionId: sessionId, runId,
            call, response, note }));
    }

    async ensureCanvasSnapshot(sessionId) {
        if (!sessionId) return;
        if (this.getState().canvas.bySessionId[sessionId]?.snapshotLoaded) return;
        if (typeof this.transport.getSessionEventsBefore !== "function") {
            // A transport without the filtered query (older direct mode) still
            // converges via live events; record the attempt so we do not spin.
            this.dispatch({ type: "canvas/snapshot", sessionId, rev: 0 });
            return;
        }
        try {
            const beforeBySlot = new Map();
            const initialBySession = this.getState().canvas.bySessionId;
            for (let slot = 1; slot <= CANVAS_SLOT_MAX; slot += 1) {
                const entry = initialBySession[canvasPrefKey(sessionId, slot)];
                if (!entry) continue;
                beforeBySlot.set(slot, {
                    rev: entry.latestRev || 0,
                    drawEventSeq: entry.drawEventSeq || 0,
                    dataEventSeq: entry.dataEventSeq || 0,
                    planeSeq: entry.planeSeq || 0,
                    latestDataRev: entry.latestDataRev || 0,
                    dataPayload: entry.dataPayload ?? null,
                });
            }
            // A 60-event window, not 1: ten interleaved slots mean the top
            // event only describes the most recently drawn slot. Latest per
            // slot wins; every drawn slot gets its snapshot.
            const rows = await this.transport.getSessionEventsBefore(
                sessionId, Number.MAX_SAFE_INTEGER, 6 * CANVAS_SLOT_MAX, ["session.canvas_updated"],
            );
            const bySlot = new Map();
            for (const row of Array.isArray(rows) ? rows : []) {
                const slot = canvasSlotOf(row?.data?.slot);
                if (slot === null) continue;
                const rev = Number(row?.data?.rev) || 0;
                if (!bySlot.has(slot) || rev > (Number(bySlot.get(slot)?.data?.rev) || 0)) bySlot.set(slot, row);
            }
            // Always at least a slot-1 snapshot (rev 0 marks snapshotLoaded
            // so this does not respin).
            if (!bySlot.has(1)) bySlot.set(1, null);
            let anyDrawn = false;
            for (const [slot, top] of bySlot) {
                const rev = Number(top?.data?.rev) || 0;
                const drawSeq = positiveEventSeq(top?.seq);
                if (rev > 0) anyDrawn = true;
                this.dispatch({
                    type: "canvas/snapshot",
                    sessionId,
                    slot,
                    rev,
                    ...(drawSeq > 0 ? { eventSeq: drawSeq } : {}),
                    ...(typeof top?.data?.name === "string" ? { name: top.data.name } : {}),
                    note: typeof top?.data?.note === "string" ? top.data.note : "",
                    sizeBytes: top?.data?.sizeBytes,
                    responseContract: top?.data?.responseContract,
                });
            }
            // The latest data tick per slot is that page's cold-load state —
            // replay only ticks recorded after the slot's latest draw so a
            // redraw resets live state here just as canvas_live does.
            if (anyDrawn) {
                const dataRows = await this.transport.getSessionEventsBefore(
                    sessionId, Number.MAX_SAFE_INTEGER, 6 * CANVAS_SLOT_MAX, ["session.canvas_data"],
                ).catch(() => []);
                const tickBySlot = new Map();
                for (const row of Array.isArray(dataRows) ? dataRows : []) {
                    const slot = canvasSlotOf(row?.data?.slot);
                    if (slot === null) continue;
                    const drawSeq = positiveEventSeq(bySlot.get(slot)?.seq);
                    const tickSeq = positiveEventSeq(row?.seq);
                    if (drawSeq > 0 && tickSeq > 0 && tickSeq <= drawSeq) continue;
                    const dr = Number(row?.data?.dataRev) || 0;
                    if (!tickBySlot.has(slot) || dr > (Number(tickBySlot.get(slot)?.data?.dataRev) || 0)) tickBySlot.set(slot, row);
                }
                for (const [slot, tick] of tickBySlot) {
                    if (!tick?.data?.dataRev) continue;
                    const tickSeq = positiveEventSeq(tick?.seq);
                    this.dispatch({
                        type: "canvas/data",
                        sessionId,
                        slot,
                        dataRev: Number(tick.data.dataRev),
                        ...(Number(tick.data.planeSeq) > 0 ? { planeSeq: Number(tick.data.planeSeq) } : {}),
                        ...(tickSeq > 0 ? { eventSeq: tickSeq } : {}),
                        durable: true,
                        payload: tick.data.payload,
                        note: typeof tick.data.note === "string" ? tick.data.note : "",
                    });
                }
                for (const [slot, top] of bySlot) {
                    const rev = Number(top?.data?.rev) || 0;
                    if (rev <= 0 || tickBySlot.has(slot)) continue;
                    const before = beforeBySlot.get(slot);
                    if (!before || before.dataPayload === null) continue;
                    const current = this.getState().canvas.bySessionId[canvasPrefKey(sessionId, slot)];
                    if (!current || current.dataPayload == null) continue;
                    if ((current.latestRev || 0) > rev) continue;
                    if (current.dataPayload !== before.dataPayload
                        || (current.planeSeq || 0) !== before.planeSeq
                        || (current.latestDataRev || 0) !== before.latestDataRev) continue;
                    const drawSeq = positiveEventSeq(top?.seq);
                    const advancedDraw = rev > before.rev
                        || (drawSeq > 0 && before.drawEventSeq > 0 && drawSeq > before.drawEventSeq)
                        || (drawSeq > 0 && before.dataEventSeq > 0 && before.dataEventSeq <= drawSeq);
                    if (!advancedDraw) continue;
                    this.dispatch({
                        type: "canvas/snapshot",
                        sessionId,
                        slot,
                        rev,
                        ...(drawSeq > 0 ? { eventSeq: drawSeq } : {}),
                        clearData: true,
                    });
                }
            }
        } catch {
            // Leave snapshotLoaded unset — the next selection retries.
        }
    }

    /**
     * An agent asked to PRESENT an already-drawn canvas — no bytes, no rev,
     * nothing marked unseen. Same guards as a draw's auto-flip: only the
     * active session, only a fresh event (a reconnect replay must not yank
     * the view), and the user's manual dismissal of that slot still wins.
     */
    applyCanvasPresented(sessionId, event) {
        const slot = canvasSlotOf(event?.data?.slot);
        if (!sessionId || slot === null) return false;
        const state = this.getState();
        if (sessionId !== state.sessions.activeSessionId) return false;
        if (state.canvas.prefs[canvasPrefKey(sessionId, slot)]?.optedOut) return false;
        const createdAt = event?.createdAt ? Date.parse(event.createdAt) : Number.NaN;
        if (Number.isFinite(createdAt) && Date.now() - createdAt > PRESENTED_ARTIFACT_FRESHNESS_MS) {
            return false;
        }
        this.dispatch({ type: "canvas/flip", sessionId, slot });
        return true;
    }

    /**
     * Listen for canvas KV changes on a session (the live path of the canvas
     * KV store). Returns an unsubscriber. Frames use this to post
     * `canvas-kv-change` into their page.
     */
    subscribeCanvasKv(sessionId, callback) {
        if (!sessionId || typeof callback !== "function") return () => {};
        if (!this._canvasKvListeners) this._canvasKvListeners = new Map();
        if (!this._canvasKvListeners.has(sessionId)) this._canvasKvListeners.set(sessionId, new Set());
        const set = this._canvasKvListeners.get(sessionId);
        set.add(callback);
        return () => {
            set.delete(callback);
            if (set.size === 0) this._canvasKvListeners.delete(sessionId);
        };
    }

    /**
     * Changes to a session's artifacts, for canvas pages that watch them: `callback({ filename, sha256 })` for each
     * file whose bytes changed, and at once for each file already known. One "artifacts" live subscription serves
     * every listener of a session; the last listener to leave ends it. A cached file preview of a changed file is
     * read again (when it is the one shown) or dropped. A deleted file (a `null` in a patch, or a known name missing
     * from a snapshot) is forgotten without a callback, and its cached preview is dropped.
     */
    subscribeCanvasArtifacts(sessionId, callback) {
        if (!sessionId || typeof callback !== "function") return () => {};
        if (typeof this.transport?.subscribeArtifactUpdates !== "function") return () => {};
        if (!this._canvasArtifactSubscriptions) this._canvasArtifactSubscriptions = new Map();
        let entry = this._canvasArtifactSubscriptions.get(sessionId);
        if (entry) {
            entry.listeners.add(callback);
            const known = [...entry.shas];
            queueMicrotask(() => {
                if (!entry.listeners.has(callback)) return;
                for (const [filename, sha256] of known) {
                    try { callback({ filename, sha256 }); } catch { /* the listener's problem */ }
                }
            });
        } else {
            entry = { listeners: new Set([callback]), shas: new Map(), unsubscribe: null };
            this._canvasArtifactSubscriptions.set(sessionId, entry);
            const current = entry;
            let unsubscribe;
            try {
                unsubscribe = this.transport.subscribeArtifactUpdates(sessionId, (update) => {
                    if (this._canvasArtifactSubscriptions?.get(sessionId) !== current) return;
                    this.applyCanvasArtifactUpdate(sessionId, current, update);
                });
            } catch (error) {
                this._canvasArtifactSubscriptions.delete(sessionId);
                throw error;
            }
            current.unsubscribe = typeof unsubscribe === "function" ? unsubscribe : null;
        }
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            entry.listeners.delete(callback);
            if (entry.listeners.size > 0 || this._canvasArtifactSubscriptions?.get(sessionId) !== entry) return;
            this._canvasArtifactSubscriptions.delete(sessionId);
            try { entry.unsubscribe?.(); } catch { /* already gone */ }
        };
    }

    /** The `[filename, sha256]` pairs the session's "artifacts" subscription knows now; empty when nothing watches it. */
    getKnownCanvasArtifactDigests(sessionId) {
        return [...(this._canvasArtifactSubscriptions?.get(sessionId)?.shas ?? [])];
    }

    applyCanvasArtifactUpdate(sessionId, entry, update) {
        if (update?.kind === "unavailable") {
            // The live plane stopped (or never started) for this session: listeners end their watches.
            entry.shas.clear();
            for (const listener of [...entry.listeners]) {
                try { listener({ unavailable: true }); } catch { /* the listener's problem */ }
            }
            return;
        }
        const data = update?.data;
        if (!data || typeof data !== "object") return;
        if (update.kind === "snapshot") {
            // A snapshot is the whole map: a known name it no longer holds was deleted (while disconnected, say).
            for (const knownName of [...entry.shas.keys()]) {
                if (typeof data[knownName] === "string" && data[knownName]) continue;
                entry.shas.delete(knownName);
                this.noteArtifactRemoved(sessionId, knownName);
            }
        }
        let cachedEntryNames = null;
        let selectedItemResolved = false;
        let selectedItem = null;
        const getSelectedItem = () => {
            if (!selectedItemResolved) {
                selectedItem = selectSelectedFileBrowserItem(this.getState()) ?? null;
                selectedItemResolved = true;
            }
            return selectedItem;
        };
        for (const [filename, sha256] of Object.entries(data)) {
            if (isOwnerOnlyArtifact(filename) || isReservedCanvasArtifact(filename)) continue;
            if (sha256 === null) {
                // A deleted file (RFC 7386 null): forget its digest, so the same bytes written again are a change.
                entry.shas.delete(filename);
                this.noteArtifactRemoved(sessionId, filename);
                continue;
            }
            if (typeof sha256 !== "string" || !sha256) continue;
            if (entry.shas.get(filename) === sha256) continue;
            entry.shas.set(filename, sha256);
            if (cachedEntryNames === null) {
                const entries = this.getState().files?.bySessionId?.[sessionId]?.entries;
                cachedEntryNames = new Set(normalizeArtifactEntries(entries).map((item) => item.filename));
            }
            this.noteArtifactChanged(sessionId, filename, cachedEntryNames, getSelectedItem);
            for (const listener of [...entry.listeners]) {
                try { listener({ filename, sha256 }); } catch { /* the listener's problem */ }
            }
        }
    }

    /**
     * A file's bytes changed. Every preview read already started for it is superseded, and its cached metadata (type,
     * size, time) is stale. A shown file with a cached or pending preview is read again; any other cached preview is
     * dropped until its next view. Only files the portal holds (a cached entry, preview or read) leave any bookkeeping
     * behind. Invalidation listeners (registerArtifactInvalidationListener) are told.
     */
    noteArtifactChanged(sessionId, filename, cachedEntryNames = null, selectedItem = undefined) {
        const key = `${sessionId}\u0000${filename}`;
        const pending = Boolean(this._previewReads?.get(key)?.size);
        supersedePreviewReads(this._previewReads, sessionId, filename);
        this.notifyArtifactInvalidated(sessionId, filename);
        const files = this.getState().files?.bySessionId?.[sessionId];
        const hasCachedEntry = cachedEntryNames instanceof Set
            ? cachedEntryNames.has(filename)
            : Boolean(findArtifactEntry(files?.entries, filename));
        if (hasCachedEntry) {
            if (!this._staleArtifactEntries) this._staleArtifactEntries = new Map();
            if (!this._staleArtifactEntries.has(sessionId)) this._staleArtifactEntries.set(sessionId, new Set());
            this._staleArtifactEntries.get(sessionId).add(filename);
        }
        const cached = Boolean(files?.previews && filename in files.previews);
        if (!cached && !pending) return;
        if (this.isArtifactShown(sessionId, filename, selectedItem)) {
            this.ensureFilePreview(sessionId, filename, { force: true }).catch(() => {});
        } else if (cached) {
            this.dispatch({ type: "files/invalidatePreview", sessionId, filename });
        }
    }

    /**
     * A file was deleted (a live `null`). Every preview read started for it is superseded and a cached preview is
     * dropped; nothing is read again and no watcher hears a change.
     */
    noteArtifactRemoved(sessionId, filename) {
        supersedePreviewReads(this._previewReads, sessionId, filename);
        const files = this.getState().files?.bySessionId?.[sessionId];
        if (files?.previews && filename in files.previews) {
            this.dispatch({ type: "files/invalidatePreview", sessionId, filename });
        }
        this.notifyArtifactInvalidated(sessionId, filename);
    }

    /**
     * Listen for artifacts whose bytes changed or that were deleted, to drop caches the controller does not hold
     * (rendered thumbnails, say): `listener(sessionId, filename)`. Returns an unsubscriber.
     */
    registerArtifactInvalidationListener(listener) {
        if (typeof listener !== "function") return () => {};
        if (!this._artifactInvalidationListeners) this._artifactInvalidationListeners = new Set();
        const listeners = this._artifactInvalidationListeners;
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    }

    notifyArtifactInvalidated(sessionId, filename) {
        for (const listener of [...(this._artifactInvalidationListeners || [])]) {
            try { listener(sessionId, filename); } catch { /* the listener's problem */ }
        }
    }

    /** Whether the file is the one a file view shows: the session's own selection, or the All sessions selection. */
    isArtifactShown(sessionId, filename, selectedItem = undefined) {
        const state = this.getState();
        if (state.files?.bySessionId?.[sessionId]?.selectedFilename === filename) return true;
        if (state.files?.selectedArtifactId === `${sessionId}/${filename}`) return true;
        const item = typeof selectedItem === "function"
            ? selectedItem()
            : (selectedItem === undefined ? selectSelectedFileBrowserItem(state) : selectedItem);
        return item?.sessionId === sessionId && item?.filename === filename;
    }

    applyCanvasDataEvent(sessionId, event) {
        const eventSeq = event?.transient !== true ? positiveEventSeq(event?.seq) : 0;
        this.dispatch({
            type: "canvas/data",
            sessionId,
            slot: Number(event?.data?.slot) || 1,
            dataRev: Number(event?.data?.dataRev),
            payload: event?.data?.payload,
            durable: event?.transient !== true,
            ...(eventSeq > 0 ? { eventSeq } : {}),
            // Both paths share the plane sequence when available. Legacy
            // events still have their independent durable dataRev counter.
            ...(Number.isFinite(Number(event?.data?.planeSeq)) ? { planeSeq: Number(event.data.planeSeq) } : {}),
            ...(event?.data?.patch && typeof event.data.patch === "object" ? { patch: event.data.patch } : {}),
            note: typeof event?.data?.note === "string" ? event.data.note : "",
        });
    }

    mergeSessionEvent(sessionId, event) {
        if (!sessionId || !event) return false;
        if (event.eventType === "session.access_revoked") {
            this.handleSessionGone(sessionId);
            return true;
        }
        if (event.eventType === IDENTITY_TOKEN_APPROVAL_EVENT) {
            event = sanitizeIdentityTokenApprovalEvent(event);
            this._handleIdentityTokenApproval(sessionId, event);
        }
        // Plane-synthesized canvas events are TRANSIENT: they update canvas
        // state and nothing else. They carry no seq — letting them into
        // history would corrupt the replay cursor — and they must never
        // appear in the transcript.
        if (event.transient === true) {
            if (event.eventType === "session.native_tasks_tick") {
                const existing = this.getState().history.bySessionId.get(sessionId);
                const history = applyNativeTaskSnapshot(existing, event.data, { sessionId, seq: event.liveSeq });
                if (history && history !== existing) this.dispatch({ type: "history/set", sessionId, history });
                return true;
            }
            if (event.eventType === "assistant.live_tick") {
                // A worker can die leaving a reasoning-only retained row.
                // On re-entry its message ID cannot match a durable final;
                // use database timestamps to reject snapshots older than an
                // already-loaded terminal event. Never use client wall time.
                const snapshotTime = event.liveUpdatedAt ? new Date(event.liveUpdatedAt).getTime() : NaN;
                if (event.data?.phase === "live" && Number.isFinite(snapshotTime)) {
                    const history = this.getState().history.bySessionId.get(sessionId);
                    if (history?.events?.some((entry) => ["session.turn_completed", "session.turn_stopped"].includes(entry.eventType)
                        && new Date(entry.createdAt).getTime() > snapshotTime)) return false;
                }
                if (!this._liveTurnIdleTimers) this._liveTurnIdleTimers = new Map();
                const pendingIdle = this._liveTurnIdleTimers.get(sessionId);
                if (pendingIdle && event.data?.phase === "idle") {
                    clearTimeout(pendingIdle);
                    this._liveTurnIdleTimers.delete(sessionId);
                }
                // The live plane and durable event stream are independent.
                // An idle tick commonly wins the race by a few milliseconds;
                // tearing down immediately makes the live answer flash out
                // before its durable replacement lands. Give reconciliation a
                // bounded grace window, then clear only if it is still live.
                if (event.data?.phase === "idle") {
                    const ended = this.getState().history.bySessionId.get(sessionId);
                    if (!ended) return true;
                    const streamId = event.data?.streamId || null;
                    const endedKeys = new Set(ended.chat.filter((item) => item.liveTurn && (
                        !streamId || item.streamId === streamId
                        || (ended.closedLiveStreams || []).includes(item.streamId)
                        || (ended.closedLiveKeys || []).includes(item.liveKey)
                    )).map((item) => item.liveKey));
                    // Never reveal a preview that has already finished. Keep
                    // only previews that crossed the reveal threshold, and
                    // close their keys now so late packets cannot revive them.
                    this.dispatch({ type: "history/set", sessionId, history: {
                        ...clearLiveTurnFromHistory(ended, null, streamId),
                        chat: ended.chat.filter((item) => !item.liveTurn || !endedKeys.has(item.liveKey) || Date.now() - item.liveStartedAt >= 200),
                    } });
                    const timer = setTimeout(() => {
                        this._liveTurnIdleTimers?.delete(sessionId);
                        const current = this.getState().history.bySessionId.get(sessionId);
                        if (!current) return;
                        const chat = current.chat.filter((item) => !item.liveTurn || !endedKeys.has(item.liveKey));
                        const cleared = chat.length === current.chat.length ? current : { ...current, chat };
                        if (cleared !== current) {
                            this.dispatch({ type: "history/set", sessionId, history: cleared });
                        }
                    }, 1_200);
                    timer.unref?.();
                    this._liveTurnIdleTimers.set(sessionId, timer);
                    return true;
                }
                const existing = this.getState().history.bySessionId.get(sessionId)
                    || { chat: [], activity: [], events: [], lastSeq: 0 };
                const liveHistory = this.preservePausedChatWindow(sessionId, existing);
                this.dispatch({
                    type: "history/set",
                    sessionId,
                    history: applyLiveTurnToHistory(liveHistory, event.data, {
                        sessionId,
                        seq: event.liveSeq,
                        createdAt: Date.now(),
                        updatedAt: event.liveUpdatedAt,
                    }),
                });
                return true;
            }
            if (event.eventType === "session.canvas_data") {
                this.applyCanvasDataEvent(sessionId, event);
            }
            if (event.eventType === "session.canvas_plane_document") {
                this.dispatch({ type: "canvas/planeDocument", sessionId, slot: event.data?.slot, planeSeq: event.data?.seq });
            }
            if (event.eventType === "session.canvas_kv") {
                // KV changes never touch the reducer: they go straight to
                // the canvas frames listening for this session, which post
                // them into the page as `canvas-kv-change`.
                const listeners = this._canvasKvListeners?.get(sessionId);
                if (listeners) {
                    for (const cb of listeners) {
                        try { cb(event.data); } catch { /* one frame's problem */ }
                    }
                }
            }
            if (event.eventType === "session.canvas_plane_released") {
                // The plane died for this session (server error/rollback).
                // Clear the reducer's takeover so legacy durable ticks — the
                // fallback path — apply again instead of being dropped.
                this.dispatch({ type: "canvas/planeReleased", sessionId });
            }
            return false;
        }
        if (this._liveTurnIdleTimers?.has(sessionId)
            && (event.eventType === "session.turn_completed"
                || event.eventType === "session.turn_stopped")) {
            clearTimeout(this._liveTurnIdleTimers.get(sessionId));
            this._liveTurnIdleTimers.delete(sessionId);
        }
        const state = this.getState();
        const existing = this.preservePausedChatWindow(
            sessionId,
            state.history.bySessionId.get(sessionId) || { chat: [], activity: [], events: [], lastSeq: 0 },
        );
        if (event.seq <= (existing.lastSeq || 0)) {
            // Already in history, but this controller may hold an outbox item
            // it did not hold when the event first arrived.
            this.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
            return false;
        }
        this.dispatch({
            type: "history/set",
            sessionId,
            history: appendEventToHistory(existing, event),
        });
        // Steer eligibility: a turn that ended, stopped, waits or asks no
        // longer accepts controls. Set it explicitly (a merge skips undefined
        // values); the detail sync below brings the authoritative value.
        if (TURN_CONTROL_ELIGIBILITY_END_EVENTS.has(event.eventType)
            && this.getState().sessions.byId[sessionId]?.acceptsTurnControl !== false) {
            this.dispatch({ type: "sessions/merged", session: { sessionId, acceptsTurnControl: false } });
        }
        // The input_required_started event carries the full question payload and
        // reaches us on the live event stream — well ahead of the slower
        // customStatus detail-sync (scheduleSessionDetailSync below). Set
        // pendingQuestion + status synchronously so an answer typed the moment the
        // question appears takes the direct sendAnswer path instead of being
        // misrouted into the outbox queue, where it would sit until a later send
        // flushed it. The eventual detail-sync reconciles to the authoritative
        // customStatus.
        const questionSession = this.getState().sessions.byId[sessionId];
        const questionEventTime = timestampMs(event.createdAt);
        const currentSessionTime = timestampMs(questionSession?.updatedAt);
        if (event.eventType === "session.input_required_started" && event.data?.question
            && (!questionEventTime || !currentSessionTime || questionEventTime >= currentSessionTime)) {
            this.dispatch({
                type: "sessions/merged",
                session: {
                    sessionId,
                    status: "input_required",
                    pendingQuestion: {
                        question: event.data.question,
                        ...(questionEventTime ? { askedAt: questionEventTime } : {}),
                        ...(Number.isSafeInteger(event.data.questionIteration) ? { iteration: event.data.questionIteration } : {}),
                        choices: Array.isArray(event.data.choices) ? event.data.choices : undefined,
                        allowFreeform: event.data.allowFreeform ?? true,
                    },
                },
            });
        }
        // Catch-up events also include answers from other windows/writers.
        // Retire the matching question before another send can use sendAnswer.
        if (event.eventType === "user.message" && questionSession?.pendingQuestion) {
            const exchange = parseAskedAndAnsweredExchange(event.data?.content);
            const pendingSince = Math.max(currentSessionTime, timestampMs(questionSession.pendingQuestion.askedAt));
            if (exchange?.question === questionSession.pendingQuestion.question
                && (!questionEventTime || !pendingSince || questionEventTime >= pendingSince)) {
                this.dispatch({ type: "sessions/merged", session: {
                    sessionId, pendingQuestion: null,
                    resolvedInputQuestion: { question: exchange.question, answeredAt: questionEventTime },
                } });
            }
        }
        // show_artifact: the agent is presenting something to look at, so the
        // inspector switches to Files and opens that preview live.
        //
        // Three guards, because "the UI moves on its own" is only acceptable
        // when it is unmistakably a response to what is happening right now:
        //
        //  - active session only. A background session finishing a dashboard
        //    must never yank the pane away from the session being read.
        //  - fresh events only. This path also runs for the catch-up burst
        //    after a reconnect; replaying an hour-old presentation as if it
        //    just happened would be a jump scare, not a feature.
        //  - live path only. Bulk history loads (ensureSessionHistory) do not
        //    come through here, so merely OPENING a session never auto-opens
        //    whatever it last presented. Reopening is what the artifact link
        //    in the transcript and the deep link are for.
        if (event.eventType === "session.artifact_presented") {
            this.maybeRevealPresentedArtifact(sessionId, event);
        }
        // Canvas: CONTENT convergence is ungated — a stale canvas_updated in a
        // reconnect replay must still advance latestRev and refresh a mounted
        // pane. Only the FLIP is guarded (below). This deliberately diverges
        // from artifact_presented, which drops stale events outright: a
        // presentation is an action, a canvas is state.
        if (event.eventType === "session.canvas_updated") {
            this.applyCanvasUpdate(sessionId, event);
        }
        if (event.eventType === "session.canvas_presented") {
            this.applyCanvasPresented(sessionId, event);
        }
        if (event.eventType === "session.canvas_data") {
            this.applyCanvasDataEvent(sessionId, event);
        }
        this.reconcileOutboxAgainstEvent(sessionId, event);
        const derivedModel = extractSessionModelFromEvent(event);
        const currentSession = this.getState().sessions.byId[sessionId] || { sessionId };
        const derivedContextUsage = applySessionUsageEvent(currentSession.contextUsage, event.eventType, event.data, {
            timestamp: event.createdAt,
        });
        if (derivedModel || derivedContextUsage) {
            this.dispatch({
                type: "sessions/merged",
                session: {
                    sessionId,
                    ...(derivedModel || {}),
                    ...(derivedContextUsage ? { contextUsage: derivedContextUsage } : {}),
                },
            });
        }
        this.maybeFlushQueuedOutbox(sessionId, this.getState().sessions.byId[sessionId] || currentSession);
        this.scheduleSessionDetailSync(sessionId);
        return true;
    }

    /**
     * Do not evict the first rendered item while its active chat is paused.
     * A fixed-size history window normally drops one old item for each live
     * append. Keeping the same numeric scrollTop then moves the actual text the
     * user is reading. Grow the in-memory window just enough for arrivals made
     * during that pause; normal bottom-follow appends resume bounded trimming.
     */
    preservePausedChatWindow(sessionId, history) {
        const state = this.getState();
        if (state.sessions.activeSessionId !== sessionId || state.ui.followBottom?.chat !== false) {
            return history;
        }
        const currentLimit = Math.max(
            DEFAULT_HISTORY_EVENT_LIMIT,
            Number(history?.loadedEventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
        );
        const requiredLimit = Math.max(
            currentLimit,
            (Array.isArray(history?.events) ? history.events.length : 0) + 1,
            (Array.isArray(history?.chat) ? history.chat.length : 0) + 4,
            (Array.isArray(history?.activity) ? history.activity.length : 0) + 1,
        );
        return requiredLimit === currentLimit ? history : { ...history, loadedEventLimit: requiredLimit };
    }

    /**
     * Read the events recorded after the last one loaded, a page of 200 at a time, up to `maxPages` pages (default 1, as
     * before). Review UI3-F6: a page that comes back full means there are more; after `maxPages` full pages the history
     * is loaded again (ensureSessionHistory, force: its own catch-up, or the recent window when it is too far behind).
     */
    async syncSessionEvents(sessionId, { maxPages = 1 } = {}) {
        if (!sessionId || typeof this.transport.getSessionEvents !== "function") return;
        const SYNC_PAGE = 200;
        const lastLoaded = () => Number(this.getState().history.bySessionId.get(sessionId)?.lastSeq || 0);
        if (!this.getState().history.bySessionId.get(sessionId)?.events) {
            await this.ensureSessionHistory(sessionId, { force: true });
            return;
        }
        // The live stream can move the history's cursor past events this read
        // still has to bring, so the read keeps its own. It stays noted until a
        // read reached the end: the next one then starts there, not at lastSeq.
        const startedEmpty = lastLoaded() === 0;
        const unread = { after: this._unreadEvents.get(sessionId)?.after ?? lastLoaded(), failed: false };
        this._unreadEvents.set(sessionId, unread);
        for (let page = 1; ; page += 1) {
            let events = null;
            try {
                events = await this.transport.getSessionEvents(sessionId, unread.after > 0 ? unread.after : undefined, SYNC_PAGE);
            } catch (error) {
                if (isSessionGoneError(error)) {
                    this.handleSessionGone(sessionId);
                    return;
                }
                unread.failed = true;
                throw error;
            }
            const rows = Array.isArray(events) ? events : [];
            // Without a position the server answers its latest page. A full one
            // has older events behind it: an empty window takes it and notes
            // that; one that holds an earlier event is loaded again as a whole.
            const latestPage = unread.after === 0 && rows.length >= SYNC_PAGE;
            if (latestPage && !startedEmpty) break;
            this.batch(() => {
                this.mergeSessionEvents(sessionId, rows);
                if (latestPage) this.dispatch({ type: "history/set", sessionId, history: {
                    ...this.getState().history.bySessionId.get(sessionId), hasOlderEvents: true } });
            });
            if (rows.length < SYNC_PAGE) {
                // A newer read inherited the note and decides for itself.
                if (this._unreadEvents.get(sessionId) === unread) this._unreadEvents.delete(sessionId);
                return;
            }
            unread.after = Number(rows.at(-1).seq);
            // A live event overtook this read: go on, or the rest is lost.
            const overtaken = lastLoaded() > unread.after;
            if (page >= maxPages && !overtaken) {
                if (maxPages > 1) break;
                unread.failed = true;
                return;
            }
            if (page >= Math.max(maxPages, CATCH_UP_SYNC_PAGES)) break;
        }
        // The load starts at the note and clears it; if it fails, the poll repeats it.
        unread.failed = true;
        await this.ensureSessionHistory(sessionId, { force: true });
    }

    /**
     * Identity sessions: a token approval request in one of this person's identity sessions. The event is only a
     * hint: it never prompts or signs in by itself. It makes the tab read the owner's pending list from the server,
     * and only a request listed there live and bound prompts (or renews silently). No token is kept.
     */
    _handleIdentityTokenApproval(sessionId, event) {
        const data = event.data || {};
        const requestId = String(data.requestId || "");
        if (!requestId || !data.scope) return;
        const session = this.getState().sessions.byId?.[sessionId];
        if (!sessionBoundToNonDefaultIdentity(session, defaultBindableIdentityId(this.getState()))) return;
        if (this._identityTokenSeenHas(requestId) || this._identityTokenExpiredHas(requestId)) return;
        if (!identityTokenApprovalFresh(event)) return;
        void this.refreshIdentityTokenRequests();
    }

    /**
     * Identity sessions: read the signed-in owner's pending approval requests from every session they own,
     * selected or not, including sub-agents and timer sessions, and queue them for the Allow prompt. The
     * server list is the truth: a queued request it no longer lists (answered in another tab, revoked,
     * expired) is dropped. A request this tab already answered never prompts again.
     */
    async refreshIdentityTokenRequests() {
        if (typeof this.transport.listIdentityTokenRequests !== "function") return;
        if (!this._identityTokensAvailable()) return;
        // A hint that arrives during a read is not lost: the list is read once more after it.
        if (this._identityQueueInFlight) {
            this._identityQueueRerun = true;
            return;
        }
        this._identityQueueInFlight = true;
        this._identityQueueRerun = false;
        const startedSeq = this._identityQueueSeq || 0;
        const listSeq = this._nextIdentityListSeq();
        let response = null;
        try {
            response = await this.transport.listIdentityTokenRequests();
        } catch {
            response = null;
        } finally {
            this._identityQueueInFlight = false;
        }
        if (response) {
            const items = Array.isArray(response.requests) ? response.requests : [];
            // A read older than one already applied (by a queue read or a confirmation) is stale and changes nothing.
            const observed = this._observeIdentityTokenList(items, listSeq);
            if (observed) {
                if (Array.isArray(response.waiting)) this._setIdentityWaiting(response.waiting);
                this._applyIdentityTokenRequests(startedSeq, observed);
            }
        }
        if (this._identityQueueRerun) {
            this._identityQueueRerun = false;
            await this.refreshIdentityTokenRequests();
        }
    }

    /**
     * The one path that applies a server list read, for a queue read and a confirmation alike. A read older than
     * the newest applied one changes nothing and returns null. Otherwise it remembers expiries (a request the server
     * will not accept, with no valid bound scope, is listed as expired), notes what is listed, closes for good every
     * known request it omits (answered, revoked or expired on the server, so an older positive answer, a retry or a
     * renewal in flight can never act on it), and only ever shortens a queued or shown request's deadline.
     * Returns the listed ids and the live bound requests by id.
     */
    _observeIdentityTokenList(items, listSeq) {
        if (!this._applyIdentityListSeq(listSeq)) return null;
        this._pruneIdentityTokenSeen();
        const listed = new Set();
        const live = new Map();
        for (const item of items) {
            const requestId = typeof item?.requestId === "string" ? item.requestId.trim() : "";
            if (!requestId) continue;
            listed.add(requestId);
            if (item.expired === true) {
                this._markIdentityTokenExpired(requestId, Number(item.expiresAt));
                continue;
            }
            const request = identityTokenQueueRequest(item);
            if (!request) continue;
            live.set(request.requestId, request);
            this._shortenIdentityTokenDeadline(request.requestId, Number(request.expiresAt));
        }
        for (const requestId of listed) this._noteIdentityTokenListed(requestId, listSeq);
        this._closeIdentityTokenRequestsAbsent(listed, listSeq);
        return { listed, live };
    }

    _applyIdentityTokenRequests(startedSeq, { listed, live }) {
        // Close a copy already queued from the live event with the expired notice.
        for (const requestId of listed) {
            if (this._identityTokenExpiredHas(requestId) && this._identityApprovalQueue().some((r) => r.requestId === requestId)) {
                this._dequeueIdentityTokenRequest(requestId, { expired: true });
            }
        }
        for (const request of live.values()) {
            if (this._identityTokenExpiredHas(request.requestId)) continue;
            if (this._identityTokenSeenHas(request.requestId)) continue;
            if (!identityTokenRequestLive(request)) continue;
            this._markIdentityTokenSeen(request.requestId, Number(request.expiresAt));
            if (request.kind === "renewal") {
                void this._renewIdentityTokenSilently(request);
                continue;
            }
            this._enqueueIdentityTokenRequest(request);
        }
        const parked = this._identityParked();
        const stillParked = parked.filter((r) => listed.has(r.requestId) && live.has(r.requestId) && !this._identityTokenExpiredHas(r.requestId));
        if (stillParked.length !== parked.length) this.dispatch({ type: "identityApprovals/parked", parked: stillParked });
        // Only requests queued before this read started can be missing from it for a reason.
        const gone = this._identityApprovalQueue().filter((r) => !listed.has(r.requestId) && r.queuedSeq <= startedSeq);
        for (const request of gone) this._dequeueIdentityTokenRequest(request.requestId, { expired: !identityTokenRequestLive(request) });
        this._showNextIdentityTokenRequest();
    }

    /**
     * Sessions waiting on the owner's approval, from the server list. A session this tab just woke stays hidden while
     * the server still lists the flag it woke (same server time); a new flag, or none, ends that.
     */
    _setIdentityWaiting(rows) {
        const woken = this._identityWoken instanceof Map ? this._identityWoken : new Map();
        const waiting = [];
        const seen = new Set();
        const listedIds = new Set(rows.map((row) => row?.sessionId));
        for (const id of [...woken.keys()]) if (!listedIds.has(id)) woken.delete(id);
        for (const row of rows) {
            const sessionId = typeof row?.sessionId === "string" ? row.sessionId : "";
            if (!sessionId || seen.has(sessionId)) continue;
            const since = Number(row.since) || 0;
            const wokeAt = woken.get(sessionId);
            if (wokeAt !== undefined && since <= wokeAt) continue;
            if (wokeAt !== undefined) woken.delete(sessionId);
            seen.add(sessionId);
            waiting.push({ sessionId, rootSessionId: typeof row.rootSessionId === "string" ? row.rootSessionId : sessionId, since });
        }
        this.dispatch({ type: "identityApprovals/waiting", waiting });
    }

    /**
     * "Retry and ask me": wake a session waiting on the owner's approval. One message, from the owner, with nothing of
     * the expired request; the server clears the flag on it, and the session's fresh request prompts as usual.
     */
    async wakeIdentityWaitingSession(sessionId) {
        const waiting = this.getState().identityApprovals?.waiting ?? [];
        const row = waiting.find((w) => w.sessionId === sessionId);
        if (!row || typeof this.transport.sendMessage !== "function") return { ok: false };
        if (!(this._identityWoken instanceof Map)) this._identityWoken = new Map();
        this._identityWoken.set(sessionId, row.since || 0);
        this.dispatch({ type: "identityApprovals/waiting", waiting: waiting.filter((w) => w.sessionId !== sessionId) });
        try {
            await this.transport.sendMessage(sessionId, IDENTITY_WAKE_PROMPT, { enqueueOnly: true });
        } catch {
            this._identityWoken.delete(sessionId);
            // The send failed, so the server kept the flag: put the Retry bar back.
            const now = this.getState().identityApprovals?.waiting ?? [];
            if (!now.some((w) => w.sessionId === sessionId)) this.dispatch({ type: "identityApprovals/waiting", waiting: [...now, row] });
            this.dispatch({ type: "ui/status", text: "Could not reach the session. Send it any message to retry." });
            return { ok: false };
        }
        if (typeof this.syncSessionEvents === "function") this.syncSessionEvents(sessionId).catch(() => {});
        return { ok: true };
    }

    /** Requests this tab has seen, kept only until their expiry plus one approval window, so the set stays small. */
    _identityTokenSeenHas(requestId) {
        return this._identityTokenSeen instanceof Map && this._identityTokenSeen.has(requestId);
    }

    _markIdentityTokenSeen(requestId, expiresAt, now = Date.now()) {
        if (!(this._identityTokenSeen instanceof Map)) this._identityTokenSeen = new Map();
        const until = Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : now + IDENTITY_TOKEN_APPROVAL_WINDOW_MS;
        this._identityTokenSeen.set(requestId, until);
    }

    _pruneIdentityTokenSeen(now = Date.now()) {
        if (this._identityTokenListedSeq instanceof Map) {
            for (const requestId of [...this._identityTokenListedSeq.keys()]) {
                if (!this._identityTokenSeenHas(requestId) && !this._identityTokenExpiredHas(requestId)) this._identityTokenListedSeq.delete(requestId);
            }
        }
        for (const set of [this._identityTokenSeen, this._identityTokenExpired, this._identityTokenDeadlines]) {
            if (!(set instanceof Map)) continue;
            for (const [requestId, until] of set) {
                if (until + IDENTITY_TOKEN_APPROVAL_WINDOW_MS < now) set.delete(requestId);
            }
        }
    }

    /** Requests the server reported expired (or unbound). Never prompted, acquired for or sent again from this tab. */
    _identityTokenExpiredHas(requestId) {
        return this._identityTokenExpired instanceof Map && this._identityTokenExpired.has(requestId);
    }

    _markIdentityTokenExpired(requestId, expiresAt, now = Date.now()) {
        if (!(this._identityTokenExpired instanceof Map)) this._identityTokenExpired = new Map();
        const until = Number.isFinite(expiresAt) && expiresAt > 0 ? Math.max(expiresAt, now) : now;
        this._identityTokenExpired.set(requestId, until);
    }

    /** Every server list read is numbered; only reads newer than the newest applied one are applied. */
    _nextIdentityListSeq() {
        this._identityListSeq = (this._identityListSeq || 0) + 1;
        return this._identityListSeq;
    }

    _applyIdentityListSeq(listSeq) {
        if (listSeq < (this._identityListApplied || 0)) return false;
        this._identityListApplied = listSeq;
        return true;
    }

    _noteIdentityTokenListed(requestId, listSeq) {
        if (!(this._identityTokenListedSeq instanceof Map)) this._identityTokenListedSeq = new Map();
        if ((this._identityTokenListedSeq.get(requestId) || 0) < listSeq) this._identityTokenListedSeq.set(requestId, listSeq);
    }

    /** Close every known request that an older read listed and the read numbered listSeq omits. */
    _closeIdentityTokenRequestsAbsent(listed, listSeq) {
        if (!(this._identityTokenListedSeq instanceof Map)) return;
        for (const [requestId, seenSeq] of this._identityTokenListedSeq) {
            if (listed.has(requestId) || seenSeq >= listSeq) continue;
            this._markIdentityTokenExpired(requestId, this._identityTokenSeen?.get?.(requestId));
        }
    }

    /**
     * Still offered right now: live by the deadline first shown and by the latest listed one, and not closed
     * (expired, or omitted by a newer server list). Checked again just before each side effect.
     */
    _identityTokenStillOffered(request, deadline) {
        if (!request || this._identityTokenExpiredHas(request.requestId) || !identityTokenRequestLive(request)) return false;
        const earliest = this._identityTokenEarliestDeadline(request.requestId, deadline);
        return !(earliest > 0 && earliest <= Date.now());
    }

    /**
     * The earliest deadline seen for a request, from any read, for its whole life in this tab: queued, shown, or with
     * a sign-in, retry or submission in flight. A later read never lengthens it.
     */
    _noteIdentityTokenDeadline(requestId, deadline) {
        if (!requestId || !Number.isFinite(deadline) || deadline <= 0) return;
        if (!(this._identityTokenDeadlines instanceof Map)) this._identityTokenDeadlines = new Map();
        const current = this._identityTokenDeadlines.get(requestId);
        if (!(current > 0) || deadline < current) this._identityTokenDeadlines.set(requestId, deadline);
    }

    _identityTokenEarliestDeadline(requestId, deadline) {
        const known = this._identityTokenDeadlines instanceof Map ? this._identityTokenDeadlines.get(requestId) : undefined;
        const all = [deadline, known].filter((d) => Number.isFinite(d) && d > 0);
        return all.length ? Math.min(...all) : 0;
    }

    /** Shorten a queued or shown request's deadline to one the server lists; never lengthen it. */
    _shortenIdentityTokenDeadline(requestId, deadline) {
        if (!Number.isFinite(deadline) || deadline <= 0) return;
        this._noteIdentityTokenDeadline(requestId, deadline);
        deadline = this._identityTokenEarliestDeadline(requestId, deadline);
        const shorter = (r) => {
            const current = Number(r.expiresAt);
            return Number.isFinite(current) && current > 0 && current <= deadline ? r
                : { ...r, expiresAt: deadline, expiresAtUtc: new Date(deadline).toISOString() };
        };
        const queue = this._identityApprovalQueue();
        if (queue.some((r) => r.requestId === requestId)) {
            this.dispatch({ type: "identityApprovals/queue", queue: queue.map((r) => (r.requestId === requestId ? shorter(r) : r)) });
        }
        const modal = this.getState().ui.modal;
        if (modal?.action === "identityTokenApproval" && modal.requestId === requestId && modal.identityTokenRequest) {
            const request = shorter(modal.identityTokenRequest);
            if (request !== modal.identityTokenRequest) {
                this.dispatch({ type: "ui/modal", modal: { ...modal, identityTokenRequest: request } });
                this._armIdentityTokenPromptExpiry(request);
            }
        }
    }

    /**
     * Ask the server whether the request is still pending, live and bound to the same session and scope, through the
     * same observation path as a queue read. Checked before a token is sent and before a request is offered again.
     * Any doubt (read failed or stale, not listed, expired, changed, a newer read omitted it, a deadline passed) is
     * null. Otherwise returns the request with the earlier of its first and listed deadlines, which callers carry on.
     */
    async _confirmIdentityTokenRequest(request) {
        const first = Number(request?.expiresAt);
        if (!this._identityTokenStillOffered(request, first)) return null;
        if (typeof this.transport.listIdentityTokenRequests !== "function") return null;
        const listSeq = this._nextIdentityListSeq();
        let items;
        try {
            const response = await this.transport.listIdentityTokenRequests();
            items = Array.isArray(response?.requests) ? response.requests : [];
        } catch {
            return null;
        }
        const observed = this._observeIdentityTokenList(items, listSeq);
        if (!observed) return null;
        // A queue read still in flight is now older than this one and will be dropped: read again after it.
        if (this._identityQueueInFlight) this._identityQueueRerun = true;
        const listed = observed.live.get(request.requestId);
        if (!listed || listed.scope !== request.scope || listed.sessionId !== request.sessionId
            || listed.targetBinding !== request.targetBinding) return null;
        this._noteIdentityTokenDeadline(request.requestId, first);
        const deadline = this._identityTokenEarliestDeadline(request.requestId, Number(listed.expiresAt));
        const live = deadline
            ? { ...request, expiresAt: deadline, expiresAtUtc: new Date(deadline).toISOString() }
            : { ...request };
        return this._identityTokenStillOffered(live, deadline) && this._identityTokenStillOffered(listed, deadline) ? live : null;
    }

    _identityApprovalQueue() {
        return this.getState().identityApprovals?.queue ?? [];
    }

    _enqueueIdentityTokenRequest(request) {
        if (!identityTokenRequestLive(request) || this._identityTokenExpiredHas(request.requestId)) return;
        const queue = this._identityApprovalQueue();
        if (queue.some((r) => r.requestId === request.requestId)) return;
        this._identityQueueSeq = (this._identityQueueSeq || 0) + 1;
        this.dispatch({ type: "identityApprovals/queue", queue: [...queue, { ...request, queuedSeq: this._identityQueueSeq }] });
    }

    _dequeueIdentityTokenRequest(requestId, { expired = false } = {}) {
        const queue = this._identityApprovalQueue();
        if (!queue.some((r) => r.requestId === requestId)) return;
        this.dispatch({ type: "identityApprovals/queue", queue: queue.filter((r) => r.requestId !== requestId) });
        const modal = this.getState().ui.modal;
        // Answered elsewhere, or expired, while shown here: close it without answering.
        if (modal?.action === "identityTokenApproval" && modal.requestId === requestId) {
            this.dispatch({ type: "ui/modal", modal: null });
        }
        // Unanswered past its expiry: the tool already failed closed; say what to do next.
        if (expired) this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
    }

    /** Show the oldest live queued request, unless another dialog is open; keep a shown prompt's count current. */
    _showNextIdentityTokenRequest() {
        const expired = this._identityApprovalQueue().filter((r) => !identityTokenRequestLive(r) || this._identityTokenExpiredHas(r.requestId));
        for (const request of expired) this._dequeueIdentityTokenRequest(request.requestId, { expired: true });
        const queue = this._identityApprovalQueue();
        const modal = this.getState().ui.modal;
        if (modal?.action === "identityTokenApproval") {
            const total = queue.length;
            if (total && modal.identityTokenQueue?.total !== total) {
                this.dispatch({ type: "ui/modal", modal: { ...modal, identityTokenQueue: { position: 1, total } } });
            }
            return;
        }
        if (modal || !queue.length) return;
        this._openIdentityTokenPrompt(queue[0], { position: 1, total: queue.length });
    }

    _openIdentityTokenPrompt(queued, identityTokenQueue = { position: 1, total: 1 }) {
        const { queuedSeq: _queuedSeq, ...request } = queued;
        const state = this.getState();
        this.dispatch({ type: "ui/modal", modal: {
            type: "confirm",
            action: "identityTokenApproval",
            title: IDENTITY_TOKEN_APPROVAL_TITLE,
            confirmLabel: "Allow",
            cancelLabel: "Deny",
            message: identityTokenApprovalMessage(request),
            sessionId: request.sessionId,
            requestId: request.requestId,
            identityTokenRequest: request,
            identityTokenQueue,
            previousFocus: state.ui.modal?.previousFocus ?? state.ui.focusRegion,
        } });
        this._armIdentityTokenPromptExpiry(request);
        const sessionId = request.askingSessionId || request.sessionId;
        if (sessionId && !state.sessions.byId?.[sessionId]) void this._loadIdentityTokenSessionTitle(request.requestId, sessionId);
    }

    /** Close the shown prompt at its expiry without an answer, and say so; the next queued request is shown. */
    _armIdentityTokenPromptExpiry(request) {
        if (this._identityPromptTimer) clearTimeout(this._identityPromptTimer);
        this._identityPromptTimer = null;
        const expiresAt = Number(request?.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= 0) return;
        const timer = setTimeout(() => {
            if (this._identityPromptTimer === timer) this._identityPromptTimer = null;
            this._expireIdentityTokenPrompt(request.requestId);
        }, Math.max(0, expiresAt - Date.now()));
        timer?.unref?.();
        this._identityPromptTimer = timer;
    }

    _expireIdentityTokenPrompt(requestId) {
        const modal = this.getState().ui.modal;
        if (modal?.action !== "identityTokenApproval" || modal.requestId !== requestId) return;
        if (identityTokenRequestLive(modal.identityTokenRequest)) {
            this._armIdentityTokenPromptExpiry(modal.identityTokenRequest);
            return;
        }
        this._dequeueIdentityTokenRequest(requestId, { expired: true });
        this._showNextIdentityTokenRequest();
        if (!this.getState().ui.modal) this._showIdentityTokenNotice("Sign-in request expired", IDENTITY_TOKEN_EXPIRED_STATUS);
    }

    /** A notice the owner must see, instead of a status line alone. */
    _showIdentityTokenNotice(title, message) {
        const state = this.getState();
        this.dispatch({ type: "ui/modal", modal: { type: "confirm", action: "alert", alert: true, title, message, confirmLabel: "OK", previousFocus: state.ui.focusRegion } });
    }

    /**
     * The one path that offers a request again after a failure (pop-up blocked, silent renewal failed, handoff
     * refused): only once the server confirms it live and bound, and only if it is still live and not expired here
     * after that read. Otherwise it is dropped. Returns whether it was offered.
     */
    async _reofferIdentityTokenRequest(request, errorText, { forceRefresh = true, quiet = false } = {}) {
        const live = await this._confirmIdentityTokenRequest(request);
        if (!live || !this._identityTokenStillOffered(live, Number(live.expiresAt))) {
            this._dequeueIdentityTokenRequest(request.requestId);
            if (!quiet) this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
            return false;
        }
        const retry = errorText ? { ...live, retryError: errorText, forceRefresh } : { ...live };
        const queue = this._identityApprovalQueue().filter((r) => r.requestId !== live.requestId);
        this._identityQueueSeq = (this._identityQueueSeq || 0) + 1;
        this.dispatch({ type: "identityApprovals/queue", queue: [{ ...retry, queuedSeq: this._identityQueueSeq }, ...queue] });
        const modal = this.getState().ui.modal;
        if (!modal) this._openIdentityTokenPrompt(this._identityApprovalQueue()[0], { position: 1, total: this._identityApprovalQueue().length });
        return true;
    }

    /** The asking session is not in the list: read its title from the server and show it if the prompt is still open. */
    async _loadIdentityTokenSessionTitle(requestId, sessionId) {
        let title = "";
        try {
            const session = await this.transport.getSession?.(sessionId);
            title = typeof session?.title === "string" ? session.title : "";
        } catch {
            return;
        }
        const modal = this.getState().ui.modal;
        if (!title || modal?.action !== "identityTokenApproval" || modal.requestId !== requestId) return;
        this.dispatch({ type: "ui/modal", modal: { ...modal, identityTokenSessionTitle: title } });
    }

    async _renewIdentityTokenSilently(request) {
        // A stale or closed renewal starts no sign-in: the tool already failed closed.
        if (!this._identityTokenStillOffered(request, Number(request.expiresAt))) return;
        // The server confirms the request and its bound target before any credential is acquired.
        const offered = await this._confirmIdentityTokenRequest(request);
        if (!offered || !this._identityTokenStillOffered(offered, Number(offered.expiresAt))) return;
        let token;
        try {
            token = await this.transport.acquireIdentityToken({
                provider: offered.credentialProvider ?? null,
                ...(offered.credentialRequest ? { request: offered.credentialRequest } : { scope: offered.scope }),
                interactive: false,
            });
        } catch {
            // Silent sign-in failed: ask the owner, but only for a request the server still lists live.
            await this._reofferIdentityTokenRequest(request, "", { quiet: true });
            return;
        }
        const live = await this._confirmIdentityTokenRequest(request);
        if (!live || !this._identityTokenStillOffered(live, Number(live.expiresAt))) return;
        await this._submitIdentityToken(live, token);
    }

    async _allowIdentityToken(request) {
        // Freshness is checked before Entra sign-in starts and again before the token is sent.
        if (!this._identityTokenStillOffered(request, Number(request.expiresAt))) {
            this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
            return;
        }
        const { retryError: _retryError, forceRefresh: forced, ...requested } = request;
        const forceRefresh = forced === true;
        // The server confirms the request and its bound target before any credential is acquired.
        const clean = await this._confirmIdentityTokenRequest(requested);
        if (!clean || !this._identityTokenStillOffered(clean, Number(clean.expiresAt))) {
            this._dequeueIdentityTokenRequest(requested.requestId);
            this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
            return;
        }
        let token;
        try {
            token = await this.transport.acquireIdentityToken(forceRefresh
                ? {
                    provider: clean.credentialProvider ?? null,
                    ...(clean.credentialRequest ? { request: clean.credentialRequest } : { scope: clean.scope }),
                    interactive: true, forceRefresh: true,
                }
                : {
                    provider: clean.credentialProvider ?? null,
                    ...(clean.credentialRequest ? { request: clean.credentialRequest } : { scope: clean.scope }),
                    interactive: true,
                });
        } catch (error) {
            const code = typeof error?.errorCode === "string" ? error.errorCode : (typeof error?.code === "string" ? error.code : "");
            if (IDENTITY_TOKEN_POPUP_CODES.has(code)) {
                this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_POPUP_BLOCKED_TEXT });
                await this._reofferIdentityTokenRequest(clean, IDENTITY_TOKEN_POPUP_BLOCKED_TEXT);
                return;
            }
            this.dispatch({ type: "ui/status", text: identityTokenSignInFailure(error) });
            await this._denyIdentityToken(clean, { quiet: true, reason: "signin_failed" });
            return;
        }
        const live = await this._confirmIdentityTokenRequest(clean);
        if (!live || !this._identityTokenStillOffered(live, Number(live.expiresAt))) {
            token = null;
            this._dequeueIdentityTokenRequest(clean.requestId);
            this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
            return;
        }
        const result = await this._submitIdentityToken(live, token);
        token = null;
        if (result.ok) return;
        // The portal refused a token (usually a cached, silent one): sign in once more in a pop-up.
        if (result.code === "IDENTITY_TOKEN_INVALID" && !forceRefresh) {
            const again = await this._confirmIdentityTokenRequest(live);
            if (!again || !this._identityTokenStillOffered(again, Number(again.expiresAt))) {
                this.dispatch({ type: "ui/status", text: IDENTITY_TOKEN_EXPIRED_STATUS });
                return;
            }
            await this._allowIdentityToken({ ...again, forceRefresh: true });
            return;
        }
        if (IDENTITY_TOKEN_RETRYABLE_CODES.has(result.code)) {
            await this._reofferIdentityTokenRequest(live, `${result.text}. Click Allow to sign in again in a pop-up, or Deny.`);
            return;
        }
        this._showIdentityTokenNotice("Sign-in not completed", `${result.text}. The call did not run. The agent will ask again if it still needs access.`);
    }

    async _submitIdentityToken(request, token) {
        try {
            await this.transport.submitIdentityToken(request.sessionId, request.requestId, token, request.action);
            this.dispatch({ type: "ui/status", text: `${identityTokenServiceLabel(request.resource)} access allowed for this session` });
            return { ok: true };
        } catch (error) {
            const text = identityTokenRefusalText("Token handoff refused", error);
            const code = text.slice("Token handoff refused: ".length);
            this.dispatch({ type: "ui/status", text, code });
            return { ok: false, code, text };
        }
    }

    _identityParked() {
        return this.getState().identityApprovals?.parked ?? [];
    }

    /** A prompt closed without an answer: the request stays open on the server and waits under Review. */
    _parkIdentityTokenRequest(request) {
        this._dequeueIdentityTokenRequest(request.requestId);
        const { retryError: _retryError, forceRefresh: _forceRefresh, queuedSeq: _queuedSeq, ...clean } = request;
        const parked = this._identityParked().filter((r) => r.requestId !== clean.requestId);
        this.dispatch({ type: "identityApprovals/parked", parked: [...parked, clean] });
        this.dispatch({ type: "ui/status", text: `${identityTokenServiceLabel(clean.resource, clean.provider)} access not answered. The request is still open: click Review to answer it.` });
    }

    /** Review: show a parked request's prompt again, once the server confirms it is still open. */
    async reviewIdentityTokenRequest(requestId) {
        const request = this._identityParked().find((r) => r.requestId === requestId);
        this.dispatch({ type: "identityApprovals/parked", parked: this._identityParked().filter((r) => r.requestId !== requestId) });
        if (!request) return { ok: false };
        return { ok: await this._reofferIdentityTokenRequest(request, "", { forceRefresh: false }) };
    }

    /** The prompt's Allow button, for the request it was shown with: another request that took its place is not answered. */
    async allowIdentityTokenPrompt(requestId) {
        const modal = this.getState().ui.modal;
        if (modal?.action !== "identityTokenApproval" || modal.identityTokenRequest?.requestId !== requestId) return;
        await this.handleCommand(UI_COMMANDS.MODAL_CONFIRM);
    }

    /** The prompt's Deny button: the only way the owner refuses a request. */
    denyIdentityTokenPrompt(requestId = this.getState().ui.modal?.identityTokenRequest?.requestId) {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "confirm" || modal.action !== "identityTokenApproval" || !modal.identityTokenRequest
            || modal.identityTokenRequest.requestId !== requestId) return;
        this.dispatch({ type: "ui/modal", modal: null });
        if (modal.previousFocus) this.setFocus(modal.previousFocus);
        this._dequeueIdentityTokenRequest(modal.identityTokenRequest.requestId);
        this._showNextIdentityTokenRequest();
        void this._denyIdentityToken(modal.identityTokenRequest, { reason: "deny_button" });
    }

    async _denyIdentityToken(request, { quiet = false, reason = "deny_button" } = {}) {
        try {
            // Only a fixed reason leaves the tab: never a provider error code or message, which could carry anything.
            await this.transport.denyIdentityToken(request.sessionId, request.requestId, request.action, { reason });
            if (!quiet) this.dispatch({ type: "ui/status", text: `${identityTokenServiceLabel(request.resource)} access denied` });
        } catch (error) {
            if (!quiet) this.dispatch({ type: "ui/status", text: identityTokenRefusalText("Deny failed", error) });
        }
    }

    mergeSessionEvents(sessionId, events) {
        if (!sessionId || !Array.isArray(events) || events.length === 0) return 0;
        let merged = 0;
        this.batch(() => {
            const loaded = this.getState().history.bySessionId.get(sessionId);
            const history = withOvertakenEvents(loaded, events, sessionId);
            if (history !== loaded) this.dispatch({ type: "history/set", sessionId, history });
            for (const event of events) {
                if (this.mergeSessionEvent(sessionId, event)) merged += 1;
            }
        });
        return merged;
    }

    queueLiveSessionEvent(sessionId, event) {
        if (!sessionId || !event) return;
        if (!this._pendingLiveEventsBySession) this._pendingLiveEventsBySession = new Map();
        let queue = this._pendingLiveEventsBySession.get(sessionId);
        const scheduleFlush = !queue;
        if (!queue) {
            queue = [];
            this._pendingLiveEventsBySession.set(sessionId, queue);
        }
        queue.push(event);
        if (scheduleFlush) {
            queueMicrotask(() => {
                this.flushPendingLiveEvents(sessionId);
            });
        }
    }

    flushPendingLiveEvents(sessionId) {
        const queued = this._pendingLiveEventsBySession?.get(sessionId);
        if (!queued || queued.length === 0) return 0;
        this._pendingLiveEventsBySession.delete(sessionId);
        if (this.activeSessionSubscriptionId !== sessionId) return 0;
        return this.mergeSessionEvents(sessionId, queued);
    }

    attachActiveSession(sessionId) {
        if (this.activeSessionSubscriptionId === sessionId && this.activeSessionUnsub) {
            return;
        }
        this.detachActiveSession();
        this.activeSessionSubscriptionId = sessionId;
        this.restoreSentPrompts(sessionId);
        this._liveStreamHeardAt = Date.now();
        this._silentStreamReadAt = sessionUpdatedAtMs(this.getState().sessions.byId[sessionId]);
        this.activeSessionUnsub = this.transport.subscribeSession(sessionId, (event) => {
            this._liveStreamHeardAt = Date.now();
            this.queueLiveSessionEvent(sessionId, event);
        }, () => {
            // After a reconnect: read the events missed during the gap.
            this.syncSessionEvents(sessionId).catch(() => {});
        });
        this.syncSessionEvents(sessionId).catch(() => {});
    }

    scheduleSessionDetailSync(sessionId, delayMs = 250) {
        if (typeof this.transport.getSession !== "function" || !sessionId) return;
        if (isVirtualSessionRowId(sessionId)) return;
        if (this.activeSessionDetailTimer) clearTimeout(this.activeSessionDetailTimer);
        this.activeSessionDetailSessionId = sessionId;
        this.activeSessionDetailTimer = setTimeout(() => {
            const targetSessionId = this.activeSessionDetailSessionId;
            this.activeSessionDetailTimer = null;
            this.activeSessionDetailSessionId = null;
            this.syncSessionDetail(targetSessionId).catch(() => {});
        }, delayMs);
    }

    scheduleSessionsRefresh(delayMs = 0) {
        if (this.sessionRefreshTimer) clearTimeout(this.sessionRefreshTimer);
        this.sessionRefreshTimer = setTimeout(() => {
            this.sessionRefreshTimer = null;
            this.refreshSessions().catch(() => {});
        }, Math.max(0, delayMs));
    }

    async syncSessionDetail(sessionId) {
        if (typeof this.transport.getSession !== "function" || !sessionId) return;
        if (isVirtualSessionRowId(sessionId)) return;
        let session = null;
        try {
            session = await this.transport.getSession(sessionId);
        } catch (error) {
            if (isSessionGoneError(error)) {
                this.handleSessionGone(sessionId);
                return;
            }
            throw error;
        }
        if (!session) return;
        const previousSession = this.getState().sessions.byId[sessionId] || null;
        if (!this._lastDetailSyncedAt) this._lastDetailSyncedAt = new Map();
        this._lastDetailSyncedAt.set(sessionId, Math.max(sessionUpdatedAtMs(previousSession), sessionUpdatedAtMs(session)));
        const patch = buildSessionMergePatch(previousSession, session);
        if (patch || previousSession?.rowVisualStatusCandidate) {
            this.dispatch({ type: "sessions/merged", session: patch || { sessionId } });
        }
        this.maybeFlushQueuedOutbox(sessionId, session);
    }

    async openCreatedSession(created, options = {}) {
        const sessionId = created.sessionId;
        // Creation is explicit navigation, even if a paged/stale catalog or
        // the current filters omit the new row. Seed the response, preserve
        // the outgoing draft, and latch the same visibility rules as a link.
        // Invalidate catalog reads that started before this row existed.
        this.sessionRefreshSeq = (this.sessionRefreshSeq || 0) + 1;
        if (this.getState().ui.promptEdit) this.exitPendingPromptEdit({ restoreDraft: true });
        this.dispatch({ type: "sessions/selected", sessionId });
        if (options.initialPromptDraft) {
            this.dispatch({
                type: "ui/promptDraft",
                sessionId,
                ...options.initialPromptDraft,
            });
        }
        this.dispatch({ type: "ui/sequenceExpandedTurns", turns: [] });
        this.dispatch({ type: "ui/sequenceSelectedTurn", turn: null });
        this.dispatch({ type: "sessions/navigationIntent", sessionId });
        this.dispatch({ type: "sessions/merged", session: normalizeSessionListRow({
            ...created,
            ...(options.groupId ? { viewerGroupId: options.groupId } : {}),
        }) });
        this.revealCreatedSession();
        this.dispatch({ type: "ui/status", text: `Created session ${sessionId.slice(0, 8)}` });
        // A follow-up read failure must not masquerade as a failed create and
        // invite a duplicate. The regular refresh loop can finish hydration.
        try {
            await this.loadSession(sessionId);
        } catch (error) {
            if (this.getState().sessions.activeSessionId === sessionId) {
                this.dispatch({ type: "ui/status", text: `Created session ${sessionId.slice(0, 8)}; could not load it yet: ${error?.message || error}` });
            }
        }
        this.scheduleSessionsRefresh(0);
    }

    _formatCreateErrorStatus(error, fallback) {
        if (isToolsSandboxRefusalCode(error?.code)) {
            return formatToolsSandboxRefusal(error).summary;
        }
        return error?.message || String(error) || fallback;
    }

    async createSession(options = {}, { _captureError = null } = {}) {
        try {
            const requestOptions = this.applyActiveGroupDefault(options);
            let created = await this.transport.createSession(requestOptions);
            // The new row wears its identity badge before the next catalog refresh.
            created = withRequestedIdentity(created, requestOptions);
            await this.placeCreatedSessionInGroup(created, requestOptions.groupId ?? null);
            await this.openCreatedSession(created, requestOptions);
            return created;
        } catch (error) {
            if (_captureError) _captureError.error = error;
            this._createRefusalStatus(error, "Failed to create session");
            return null;
        }
    }

    async createSessionForAgent(agentName, options = {}, { _captureError = null } = {}) {
        if (typeof this.transport.createSessionForAgent !== "function") {
            throw new Error("Named-agent session creation is not supported by this transport");
        }
        try {
            const requestOptions = this.applyActiveGroupDefault(options);
            let created = await this.transport.createSessionForAgent(agentName, requestOptions);
            // The new row wears its identity badge before the next catalog refresh.
            created = withRequestedIdentity(created, requestOptions);
            // Count the start for this person's "most used" ordering. Deliberately
            // not awaited: the picker's sort order must never delay opening the
            // session that was just created, and a lost count only reorders a list.
            this._recordAgentPickerUse(agentName);
            await this.placeCreatedSessionInGroup(created, requestOptions.groupId ?? null);
            await this.openCreatedSession(created, requestOptions);
            return created;
        } catch (error) {
            if (_captureError) _captureError.error = error;
            this._createRefusalStatus(error, "Failed to create session");
            return null;
        }
    }

    _createRefusalStatus(error, fallback) {
        const identityText = identityRefusalText(error);
        this.dispatch({
            type: "ui/status",
            text: identityText ?? this._formatCreateErrorStatus(error, fallback),
            ...(identityText ? { code: error.code } : {}),
        });
    }

    /**
     * Stage 2.3 (P2, P3, D8): make a session for a package's Workflow Definition (`ref`, <package>/<name>): the server attaches
     * the definition, locked, gives the session its card and how to coordinate it, and asks it to greet the person and ask for
     * the inputs it needs. The model is the one chosen (else the deployment's default). Never throws: a refusal is a status.
     */
    async createSessionForWorkflow(ref, options = {}, { _captureError = null } = {}) {
        if (typeof this.transport.createSessionForWorkflow !== "function") {
            this.dispatch({ type: "ui/status", text: "This connection cannot make a session for a Workflow." });
            return null;
        }
        try {
            const requestOptions = this.applyActiveGroupDefault({
                ...(options.model ? { model: options.model } : {}),
                ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
                ...(options.contextTier ? { contextTier: options.contextTier } : {}),
                ...(options.groupId ? { groupId: options.groupId } : {}),
                ...(options.visibility ? { visibility: options.visibility } : {}),
                ...(options.toolsSandbox ? { toolsSandbox: options.toolsSandbox } : {}),
                ...(typeof options.identityId === "string" && options.identityId ? { identityId: options.identityId } : {}),
            });
            const created = withRequestedIdentity(await this.transport.createSessionForWorkflow(ref, requestOptions), requestOptions);
            await this.placeCreatedSessionInGroup(created, requestOptions.groupId ?? null);
            await this.openCreatedSession(created, requestOptions);
            return created;
        } catch (error) {
            if (_captureError) _captureError.error = error;
            this._createRefusalStatus(error, "The session for the Workflow could not be made.");
            return null;
        }
    }

    /**
     * Post-create placement follow-up. createSession's groupId only places
     * when an owner principal reaches the catalog (web mode places
     * server-side; the local host passes no owner), so when a group was
     * requested, place explicitly — idempotent where the server already did.
     * Skipped when the create response already reports the placement.
     */
    async placeCreatedSessionInGroup(created, groupId) {
        if (!groupId || !created?.sessionId) return;
        if (typeof this.transport.placeSessionsInGroup !== "function") return;
        if ((created.viewerGroupId ?? null) === groupId) return;
        await this.transport.placeSessionsInGroup([created.sessionId], groupId).catch(() => {});
    }

    getMovableGroupSessionSelection() {
        const state = this.getState();
        // Deselected means deselected. The active session still drives the
        // chat and inspector panes after an empty-space click, but it is no
        // longer a LIST selection — so list actions must not silently act on
        // it. With nothing selected the folder button offers only "New Group".
        const activeIds = state.sessions.activeSessionId && !state.sessions.listDeselected
            ? [state.sessions.activeSessionId]
            : [];
        const selectedIds = Array.isArray(state.sessions.selectedIds) && state.sessions.selectedIds.length > 0
            ? state.sessions.selectedIds
            : activeIds;
        return selectedIds
            .map((id) => state.sessions.byId[id])
            .filter((session) => session && !session.isSystem && !session.isGroup && !session.parentSessionId);
    }

    async openMoveToGroupModal() {
        const state = this.getState();
        const eligible = this.getMovableGroupSessionSelection();

        if (eligible.length === 0) {
            // With a GROUP active, the folder button means "this group":
            // rename it. (Creating from here always made a second group —
            // reported as a surprise on the phone.)
            const active = state.sessions.activeSessionId
                ? state.sessions.byId[state.sessions.activeSessionId]
                : null;
            if (active?.isGroup && active.groupId) {
                return this.openRenameGroupModal(active);
            }
            // Nothing selected is a legitimate intent: make an empty folder to
            // drag sessions into, rather than scolding the user.
            return this.openCreateEmptyGroupModal();
        }
        if (typeof this.transport.listSessionGroups !== "function") {
            this.dispatch({ type: "ui/status", text: "Session groups are not supported by this transport" });
            return null;
        }

        // The server returns only the viewer's own groups, and placement is
        // viewer-private — any readable non-system selection is movable, so
        // mixed-owner selections are allowed and every group is offered.
        const groups = await this.transport.listSessionGroups().catch(() => []);
        const sessionIds = eligible.map((session) => session.sessionId);
        const firstGroupId = eligible.length === 1 ? eligible[0].groupId || null : null;
        const items = [
            {
                id: "__no_group__",
                kind: "noGroup",
                label: "[No Group]",
                description: "Remove the selected session(s) from any group.",
                groupId: null,
                memberCount: 0,
            },
            {
                id: "__new_group__",
                kind: "newGroup",
                label: "[New Group]",
                description: "Create a new group, then move the selected session(s) into it.",
                groupId: null,
                memberCount: 0,
            },
            ...(Array.isArray(groups) ? groups : []).map((group) => ({
                id: group.groupId,
                kind: "group",
                label: group.title || group.groupId,
                description: group.description || "Move selected session(s) into this group.",
                groupId: group.groupId,
                memberCount: group.memberCount ?? 0,
            })),
        ];
        const selectedIndex = firstGroupId
            ? Math.max(0, items.findIndex((item) => item.groupId === firstGroupId))
            : Math.min(1, items.length - 1);

        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionGroupPicker",
                title: eligible.length === 1 ? "Move Session to Group" : `Move ${eligible.length} Sessions to Group`,
                previousFocus: state.ui.focusRegion,
                sessionIds,
                sessionLabels: eligible.map((session) => session.title || session.sessionId.slice(0, 8)),
                selectedIndex: selectedIndex >= 0 ? selectedIndex : 0,
                items,
            },
        });
        this.dispatch({
            type: "ui/status",
            text: "Choose a group, [New Group], or [No Group]",
        });
        return items;
    }

    async createSessionGroupFromSelection() {
        return this.openMoveToGroupModal();
    }

    /** Rename the active group in place (same modal, rename mode). */
    openRenameGroupModal(group) {
        if (typeof this.transport.updateSessionGroup !== "function") {
            this.dispatch({ type: "ui/status", text: "Group rename is not supported by this transport" });
            return null;
        }
        const state = this.getState();
        const current = String(group.title || "").trim();
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionGroupName",
                mode: "rename",
                groupId: group.groupId,
                title: "Rename Group",
                previousFocus: state.ui.focusRegion,
                sessionIds: [],
                value: current,
                cursorIndex: current.length,
                maxLength: 80,
            },
        });
        this.dispatch({ type: "ui/status", text: "Edit the group name and press Enter" });
        return null;
    }

    /** Name-and-create an EMPTY group (no sessions), ready to drag into. */
    async openCreateEmptyGroupModal() {
        if (typeof this.transport.createSessionGroup !== "function") {
            this.dispatch({ type: "ui/status", text: "Session grouping is not supported by this transport" });
            return null;
        }
        const state = this.getState();
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionGroupName",
                title: "New Group",
                previousFocus: state.ui.focusRegion,
                sessionIds: [],
                value: "",
                cursorIndex: 0,
                maxLength: 80,
            },
        });
        this.dispatch({ type: "ui/status", text: "Name the new group and press Enter" });
        return null;
    }

    async moveSessionsToGroup(groupId, sessionIds, { statusTitle = null } = {}) {
        const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id || "").trim()).filter(Boolean)));
        if (ids.length === 0) {
            this.dispatch({ type: "ui/status", text: "No sessions selected to move" });
            return null;
        }
        let placementResults = null;
        if (typeof this.transport.placeSessionsInGroup === "function") {
            placementResults = await this.transport.placeSessionsInGroup(ids, groupId ?? null);
        } else if (typeof this.transport.moveSessionsToGroup === "function") {
            await this.transport.moveSessionsToGroup(groupId ?? null, ids);
        } else if (groupId && typeof this.transport.assignSessionsToGroup === "function") {
            await this.transport.assignSessionsToGroup(groupId, ids);
        } else {
            this.dispatch({ type: "ui/status", text: "Moving sessions between groups is not supported by this transport" });
            return null;
        }

        const resultRows = Array.isArray(placementResults) ? placementResults.filter(Boolean) : null;
        const skippedRows = resultRows ? resultRows.filter((row) => row.placed !== true) : [];
        const placedCount = resultRows
            ? resultRows.filter((row) => row.placed === true).length
            : ids.length;

        this.dispatch({ type: "sessions/selectClear" });
        await this.refreshSessions();
        if (groupId && placedCount > 0) {
            await this.loadSession(`group:${groupId}`).catch(() => {});
        }
        const target = groupId ? `group ${statusTitle || groupId}` : "No Group";
        const skippedSummary = skippedRows.length > 0
            ? ` · skipped ${skippedRows.length} (${summarizePlacementSkips(skippedRows)})`
            : "";
        this.dispatch({
            type: "ui/status",
            text: placedCount > 0
                ? `Moved ${placedCount} session${placedCount === 1 ? "" : "s"} to ${target}${skippedSummary}`
                : `No sessions moved to ${target}${skippedSummary}`,
        });
        return placedCount > 0;
    }

    async confirmSessionGroupPickerModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupPicker") return;
        const item = modal.items?.[modal.selectedIndex || 0];
        if (!item) return;
        if (item.kind === "newGroup") {
            const baseTitle = (modal.sessionLabels || []).length === 1
                ? `${modal.sessionLabels[0]} Group`
                : `${(modal.sessionIds || []).length} Session Group`;
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "sessionGroupName",
                    title: "New Group",
                    previousFocus: modal.previousFocus,
                    sessionIds: modal.sessionIds || [],
                    value: baseTitle,
                    cursorIndex: baseTitle.length,
                    maxLength: 80,
                },
            });
            this.dispatch({ type: "ui/status", text: "Name the new group and press Enter" });
            return;
        }

        const previousFocus = modal.previousFocus;
        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) this.setFocus(previousFocus);
        try {
            await this.moveSessionsToGroup(item.kind === "noGroup" ? null : item.groupId, modal.sessionIds || [], { statusTitle: item.label });
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Move failed: ${error?.message || String(error)}` });
        }
    }

    // ── Session workspaces (docs/proposals/session-workspaces.md 4.8) ──
    // The active session's workspace view comes from the session stats load
    // (getSessionWorkspace). Every change passes the revision it was read
    // at, so a stale view gets WORKSPACE_REVISION_CONFLICT, not a lost write.

    _workspaceTarget(verb) {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        const session = sessionId ? state.sessions.byId[sessionId] : null;
        if (!session || session.isGroup) {
            this.dispatch({ type: "ui/status", text: `Select a session to ${verb} its workspace` });
            return null;
        }
        const view = state.sessionStats?.bySessionId?.[sessionId]?.workspace || null;
        // A workspace command is a person's input too: a session in a workflow agent state's subtree takes none (design
        // 03; the server refuses it as well).
        const inputNote = selectWorkflowInputNote(state, sessionId);
        if (inputNote) {
            this.dispatch({ type: "ui/status", text: inputNote });
            return null;
        }
        return { sessionId, session, view, revision: Number.isInteger(view?.revision) ? view.revision : 0 };
    }

    /**
     * The portal's Workspace tab on request (Manage session → Workspace →
     * Files): show the side pane (the canvas column), then pick its
     * Workspace tab. Nothing opens the pane by itself.
     */
    openWorkspaceFiles() {
        const sessionId = this.getState().sessions.activeSessionId || null;
        this.dispatch({ type: "ui/canvasOpen", open: true, ...(sessionId ? { sessionId } : {}) });
        this.dispatch({ type: "ui/sidePaneTab", tab: "workspace" });
    }

    async _afterWorkspaceChange(sessionId, text) {
        this.dispatch({ type: "ui/status", text });
        await this.ensureSessionStats({ force: true });
        this.scheduleSessionDetailSync?.(sessionId, 100);
    }

    async openSetWorkspaceModal() {
        if (typeof this.transport.setSessionWorkspace !== "function") {
            this.dispatch({ type: "ui/status", text: "Workspaces are not supported by this deployment" });
            return;
        }
        const target = this._workspaceTarget("set");
        if (!target) return;
        const current = target.view?.workspace;
        const value = current ? (current.folder ? `${current.root}/${current.folder}` : current.root) : "";
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionWorkspace",
                title: `Workspace (${shortSessionIdValue(target.sessionId)})`,
                sessionId: target.sessionId,
                previousFocus: this.getState().ui.focusRegion,
                value,
                cursorIndex: value.length,
                expectedRevision: target.revision,
                current: current || null,
                maxLength: 1200,
            },
        });
        // The roots the deployment serves, so the dialog can list them. The
        // call is for the session's owner only: anyone else sees no list.
        if (typeof this.transport.listSessionWorkspaceFolders !== "function") return;
        let roots = [];
        try {
            const listed = await this.transport.listSessionWorkspaceFolders(target.sessionId);
            roots = Array.isArray(listed?.roots) ? listed.roots.filter((root) => typeof root === "string" && root) : [];
        } catch {
            return;
        }
        const modal = this.getState().ui.modal;
        if (roots.length === 0 || modal?.type !== "sessionWorkspace" || modal.sessionId !== target.sessionId) return;
        this.updateSetWorkspaceModal({ roots });
    }

    updateSetWorkspaceModal(updater) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return null;
        const nextModal = typeof updater === "function" ? updater(modal) : updater;
        if (!nextModal) return null;
        this.dispatch({ type: "ui/modal", modal: { ...modal, ...nextModal } });
        return this.getState().ui.modal;
    }

    setSetWorkspaceValue(value, cursorIndex = String(value || "").length) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        const safeValue = clampRenameSessionValue(value, modal.maxLength || 1200);
        this.updateSetWorkspaceModal({ value: safeValue, cursorIndex: clampPromptCursor(safeValue, cursorIndex) });
    }

    insertSetWorkspaceText(text) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        const next = insertPromptTextAtCursor(modal.value || "", modal.cursorIndex || 0, clampRenameSessionValue(text, modal.maxLength || 1200));
        this.setSetWorkspaceValue(next.prompt, next.cursor);
    }

    deleteSetWorkspaceChar() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        const next = deletePromptCharBackward(modal.value || "", modal.cursorIndex || 0);
        this.setSetWorkspaceValue(next.prompt, next.cursor);
    }

    moveSetWorkspaceCursor(delta) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        this.setSetWorkspaceValue(modal.value || "", clampPromptCursor(modal.value || "", (modal.cursorIndex || 0) + delta));
    }

    moveSetWorkspaceCursorToBoundary(kind) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        this.setSetWorkspaceValue(modal.value || "", kind === "start" ? 0 : String(modal.value || "").length);
    }

    /** `root/folder` or `root`; an empty value clears the workspace (after a confirm). */
    async confirmSetWorkspaceModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionWorkspace") return;
        const text = String(modal.value || "").trim();
        const previousFocus = modal.previousFocus;
        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) this.setFocus(previousFocus);
        if (!text) {
            await this.clearActiveSessionWorkspace();
            return;
        }
        const slash = text.indexOf("/");
        // The dialog edits the working folder only. The extra folders go
        // with the record, or the whole-record set would drop them.
        const extra = modal.current?.extra && typeof modal.current.extra === "object" ? modal.current.extra : null;
        const workspace = {
            ...(slash < 0 ? { root: text } : { root: text.slice(0, slash), folder: text.slice(slash + 1) }),
            ...(extra && Object.keys(extra).length > 0 ? { extra } : {}),
        };
        this.dispatch({ type: "ui/status", text: `Setting the workspace of ${shortSessionIdValue(modal.sessionId)}...` });
        try {
            const result = await this.transport.setSessionWorkspace(modal.sessionId, { expectedRevision: modal.expectedRevision ?? 0, workspace });
            const done = result?.status === "pending"
                ? "Workspace change queued: the session applies it after its turn"
                : result?.status === "unchanged" ? "Workspace unchanged" : `Workspace set (revision ${result?.revision ?? "?"})`;
            await this._afterWorkspaceChange(modal.sessionId, done);
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Set workspace failed: ${error?.message || String(error)}` });
        }
    }

    async clearActiveSessionWorkspace({ confirmed = false } = {}) {
        if (typeof this.transport.setSessionWorkspace !== "function") {
            this.dispatch({ type: "ui/status", text: "Workspaces are not supported by this deployment" });
            return;
        }
        const target = this._workspaceTarget("clear");
        if (!target) return;
        if (!target.view?.workspace) {
            this.dispatch({ type: "ui/status", text: "This session has no workspace" });
            return;
        }
        if (!confirmed) {
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Clear Workspace",
                    message: target.view?.workspace?.extra && Object.keys(target.view.workspace.extra).length > 0
                        ? "Clear this session's workspace, its extra folders too? The next turn runs in the default working directory. No files are deleted."
                        : "Clear this session's workspace? The next turn runs in the default working directory. No files are deleted.",
                    confirmLabel: "Clear",
                    action: "clearSessionWorkspace",
                    sessionId: target.sessionId,
                    previousFocus: this.getState().ui.focusRegion,
                },
            });
            return;
        }
        try {
            const result = await this.transport.setSessionWorkspace(target.sessionId, { expectedRevision: target.revision, workspace: null });
            await this._afterWorkspaceChange(target.sessionId, result?.status === "pending"
                ? "Workspace clear queued: the session applies it after its turn"
                : `Workspace cleared (revision ${result?.revision ?? "?"})`);
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Clear workspace failed: ${error?.message || String(error)}` });
        }
    }

    async retryActiveSessionWorkspace() {
        if (typeof this.transport.retrySessionWorkspace !== "function") {
            this.dispatch({ type: "ui/status", text: "Workspaces are not supported by this deployment" });
            return;
        }
        const target = this._workspaceTarget("retry");
        if (!target) return;
        if (target.view?.status !== "unavailable") {
            this.dispatch({ type: "ui/status", text: "The workspace is not held; nothing to retry" });
            return;
        }
        try {
            await this.transport.retrySessionWorkspace(target.sessionId);
            await this._afterWorkspaceChange(target.sessionId, "Workspace retry requested: held prompts run if it is back");
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Retry workspace failed: ${error?.message || String(error)}` });
        }
    }

    updateSessionGroupNameModal(updater) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return null;
        const nextModal = typeof updater === "function" ? updater(modal) : updater;
        if (!nextModal) return null;
        this.dispatch({ type: "ui/modal", modal: { ...modal, ...nextModal } });
        return this.getState().ui.modal;
    }

    setSessionGroupNameValue(value, cursorIndex = String(value || "").length) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        const safeValue = clampRenameSessionValue(value, modal.maxLength || 80);
        const safeCursor = clampPromptCursor(safeValue, cursorIndex);
        this.updateSessionGroupNameModal({ value: safeValue, cursorIndex: safeCursor });
    }

    insertSessionGroupNameText(text) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        const next = insertPromptTextAtCursor(modal.value || "", modal.cursorIndex || 0, clampRenameSessionValue(text, modal.maxLength || 80));
        this.setSessionGroupNameValue(next.prompt, next.cursor);
    }

    deleteSessionGroupNameChar() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        const next = deletePromptCharBackward(modal.value || "", modal.cursorIndex || 0);
        this.setSessionGroupNameValue(next.prompt, next.cursor);
    }

    moveSessionGroupNameCursor(delta) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        this.setSessionGroupNameValue(modal.value || "", clampPromptCursor(modal.value || "", (modal.cursorIndex || 0) + delta));
    }

    moveSessionGroupNameCursorToBoundary(kind) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        this.setSessionGroupNameValue(modal.value || "", kind === "start" ? 0 : String(modal.value || "").length);
    }

    async confirmSessionGroupNameModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionGroupName") return;
        const title = String(modal.value || "").trim();
        if (!title) {
            this.dispatch({ type: "ui/status", text: "Group name cannot be empty" });
            return;
        }
        if (modal.mode === "rename" && modal.groupId) {
            const previousFocusRename = modal.previousFocus;
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocusRename) this.setFocus(previousFocusRename);
            try {
                await this.transport.updateSessionGroup(modal.groupId, { title });
                this.dispatch({ type: "ui/status", text: `Renamed group to "${title}"` });
                await this.refreshSessions().catch(() => {});
            } catch (error) {
                this.dispatch({ type: "ui/status", text: `Rename failed: ${error?.message || String(error)}` });
            }
            return;
        }
        if (typeof this.transport.createSessionGroup !== "function") {
            this.dispatch({ type: "ui/status", text: "Session grouping is not supported by this transport" });
            return;
        }
        const previousFocus = modal.previousFocus;
        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) this.setFocus(previousFocus);

        try {
            // No owner key: the transport/server stamps the caller's
            // principal. The UI never infers group ownership from the
            // selected sessions (owner: null is reserved for the portal
            // runtime's anonymous path).
            const group = await this.transport.createSessionGroup({
                title,
                description: `${(modal.sessionIds || []).length} grouped session${(modal.sessionIds || []).length === 1 ? "" : "s"}`,
                sessionIds: modal.sessionIds || [],
            });
            const ids = modal.sessionIds || [];
            if (ids.length === 0) {
                // An empty folder is the point — refresh so it appears, and
                // say so instead of reporting "nothing to move".
                this.dispatch({ type: "ui/status", text: `Created group "${group.title || title}"` });
                await this.refreshSessions().catch(() => {});
            } else {
                await this.moveSessionsToGroup(group.groupId, ids, { statusTitle: group.title || title });
            }
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Move failed: ${error?.message || String(error)}` });
        }
    }

    applyActiveGroupDefault(options = {}) {
        if (options && Object.prototype.hasOwnProperty.call(options, "groupId")) {
            return options;
        }
        const state = this.getState();
        const activeSession = state.sessions?.activeSessionId
            ? state.sessions.byId[state.sessions.activeSessionId]
            : null;
        // ONLY when the selected row is the folder itself. Selecting a folder
        // and pressing New is the user pointing at it; inheriting the group
        // from a selected MEMBER is not — it filed new sessions inside
        // whichever folder happened to hold the last session read, so a new
        // session appeared buried mid-list instead of at the end where the
        // sort puts an unplaced row.
        if (!activeSession?.isGroup) return options;
        const groupId = activeSession.groupId || sessionGroupIdFromRowId(activeSession.sessionId);
        return groupId ? { ...options, groupId } : options;
    }

    getActiveSession(state = this.getState()) {
        const sessionId = state.sessions?.activeSessionId;
        return sessionId ? state.sessions.byId[sessionId] || null : null;
    }



    /**
     * Opens the agent step of the new-session flow.
     *
     * This step needs a network round trip (listCreatableAgents) before it can
     * render, and it is reached from the middle of a modal chain. Callers used
     * to close the current step BEFORE awaiting it, which left the overlay
     * unmounted for the length of that fetch — the dialog visibly blinked out
     * and back on the way to the agent list.
     *
     * So nothing is dismissed until we know what replaces it: on success the
     * new modal REPLACES the open one in a single dispatch and the overlay
     * never leaves the screen; only the paths that open no modal at all close
     * it. `previousFocus` is threaded from the previous step because that step
     * is deliberately still up, so it cannot be recovered from focus state.
     */
    async openSessionAgentPicker(options = {}, previousFocusOverride = null, defaultError = null) {
        const previousFocus = previousFocusOverride ?? this.getState().ui.focusRegion;
        const dismiss = () => {
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) {
                this.setFocus(previousFocus);
            }
        };

        const before = fromStep(this.getState().ui.modal);
        const dialog = before?.kept?.dialog;
        if (dialog) {
            this.dispatch({ type: "ui/modal", modal: { ...dialog, ...before, error: null, tab: dialog.tab === "sandbox" ? "sandbox" : null, sessionOptions: options } });
            await this._resumeSandboxTab();
            return;
        }
        // The answers count only for the last Next, and only while its step is open with the same selection.
        const asked = this.getState().ui.modal;
        const isLastNext = this.openQuestion("sessionDialog");
        const hasLeft = () => !isLastNext() || ["type", "items", "selectedIndex"].some((key) => this.getState().ui.modal?.[key] !== asked?.[key]);

        // The sandboxes load beside the agents.
        const refused = defaultError ? { force: true, mustChoose: true } : null;
        let sandbox = null;
        let isKnown;
        const sandboxKnown = new Promise((resolve) => { isKnown = resolve; });
        const sandboxRead = this._readSandboxTab((next) => {
            sandbox = next;
            isKnown();
            this._patchSandboxTab(next);
        }, { selection: options.toolsSandbox, ...refused });

        let agents = [];
        try {
            agents = typeof this.transport.listCreatableAgents === "function"
                ? await this.transport.listCreatableAgents()
                : [];
            this.rememberAgentTitles(agents);
        } catch (error) {
            if (hasLeft()) return;
            // The previous step is deliberately still on screen. If the fetch
            // fails we own dismissing it — otherwise the flow strands on a step
            // whose Enter key has already been consumed.
            dismiss();
            this.dispatch({
                type: "ui/status",
                text: `Could not load agents: ${error?.message || error}`,
            });
            return;
        }
        // Stage 2.3 (P1): the packages' Workflow Definitions join the picker. Best effort: a list that cannot be read leaves
        // the agents as they are.
        let workflowItems = [];
        if (typeof this.transport.listCreatableWorkflows === "function") {
            try {
                workflowItems = workflowPickerItems(await this.transport.listCreatableWorkflows());
            } catch {
                workflowItems = [];
            }
        }
        const sessionPolicy = typeof this.transport.getSessionCreationPolicy === "function"
            ? this.transport.getSessionCreationPolicy()
            : null;
        const allowGeneric = sessionPolicy?.creation?.allowGeneric ?? true;
        if (!Array.isArray(agents)) agents = [];

        const listsIdentities = typeof this.transport.listBindableIdentities === "function";
        const hasOnlyGeneric = agents.length === 0 && workflowItems.length === 0;
        // Without agents, the dialog opens only for a person who has sandboxes. That is one question, or none if they are known to be off.
        if (hasOnlyGeneric && allowGeneric && !listsIdentities && this.getState().admin?.sandboxes?.enabled !== false) await Promise.race([sandboxRead, sandboxKnown]);
        if (hasLeft()) return;
        if (!defaultError && hasOnlyGeneric && !(allowGeneric && (sandbox || listsIdentities))) {
            dismiss();
            if (!allowGeneric) {
                this.dispatch({
                    type: "ui/status",
                    text: "No user-creatable agents are available for this app",
                });
                return;
            }
            const capture = { error: null };
            const created = await this.createSession(options, { _captureError: capture });
            if (created || this.getState().ui.modal || !defaultSandboxRefused(options, capture.error)) return;
            await this.openSessionAgentPicker(options, previousFocus, capture.error);
            return;
        }

        // The Identity section: every identity the server lists, read again on every open, the default preselected.
        // It opens loading; a list that cannot be read shows its error with Retry, and the picker refuses to create.
        const identitySeq = typeof this.transport.listBindableIdentities === "function" ? this._nextPickerIdentitySeq() : null;

        // The CATALOG (every agent, section-agnostic). The visible row list is
        // derived from it by buildAgentPickerItems, which is re-run whenever a
        // section is expanded or collapsed.
        const agentItems = [];
        for (const agent of agents) {
            const agentName = String(agent?.name || "").trim();
            if (!agentName) continue;
            agentItems.push({
                id: agentName,
                kind: "agent",
                agentName,
                title: formatAgentDisplayTitle(agentName, agent?.title),
                description: String(agent?.description || "").trim(),
                tools: Array.isArray(agent?.tools) ? agent.tools.filter(Boolean) : [],
                splash: typeof agent?.splash === "string" && agent.splash.trim() ? agent.splash : null,
                splashMobile: typeof agent?.splashMobile === "string" && agent.splashMobile.trim() ? agent.splashMobile : null,
                initialPrompt: typeof agent?.initialPrompt === "string" && agent.initialPrompt.trim() ? agent.initialPrompt : null,
                // Agent-package provenance (docs/proposals/agent-packages.md):
                // "mine" = my user-scope package agents; everything else
                // (baked/built-in + shared packages) groups under Shared.
                //
                // Ownership is the transport's call — it knows the viewer. An
                // admin sees OTHER users' user-scoped packages, so scope alone
                // put their agents under "My agents". A transport that does not
                // report `mine` is single-user or legacy, where user-scope does
                // mean mine.
                group: agent?.source === "package" && agent?.scope === "user" && agent?.mine !== false
                    ? "mine"
                    : "shared",
                packageName: agent?.packageName || null,
                packageTitle: agent?.packageTitle || null,
                packageSemver: agent?.packageSemver || null,
                packageScope: agent?.scope || null,
                ownerLabel: agent?.ownerLabel || null,
                startedBy: Array.isArray(agent?.startedBy) ? agent.startedBy.filter(Boolean) : [],
                // RAW: undefined means "not declared". The default is applied
                // in orderAgentsByComposition, which is the only place that
                // knows whether a creator actually resolved.
                supportsDirectStart: typeof agent?.supportsDirectStart === "boolean" ? agent.supportsDirectStart : undefined,
                builtin: agent?.source !== "package",
                // Whether this agent can run as you, from the server (absent: not known, so not offered).
                ...(agent?.runAsMe && typeof agent.runAsMe === "object" ? { runAsMe: { eligible: agent.runAsMe.eligible === true,
                    reason: typeof agent.runAsMe.reason === "string" ? agent.runAsMe.reason : null,
                    ...(agent.runAsMe.identities && typeof agent.runAsMe.identities === "object" ? { identities: agent.runAsMe.identities } : {}) } } : {}),
            });
        }
        const catalog = [
            ...agentItems.filter((item) => item.group === "shared"),
            ...agentItems.filter((item) => item.group === "mine"),
        ];
        const genericItem = allowGeneric
            ? {
                id: "__generic__",
                kind: "generic",
                group: "generic",
                title: "Generic Session",
                description: "Open-ended session with no specialized agent boundary.",
                tools: [],
                splash: null,
                splashMobile: null,
                initialPrompt: null,
                supportsDirectStart: true,
            }
            : null;

        // Per-person start counts, so "most used" means most used BY YOU.
        // Best-effort: a profile that cannot be read just sorts alphabetically
        // rather than failing the picker open.
        const usage = await this._loadAgentPickerUsage();
        const sort = AGENT_PICKER_SORTS.includes(this._agentPickerSort)
            ? this._agentPickerSort
            : AGENT_PICKER_DEFAULT_SORT;
        const items = buildAgentPickerItems(catalog, { query: "", sort, usage, genericItem, workflowItems });
        if (hasLeft()) return;

        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "sessionAgentPicker",
                ...before,
                ...(defaultError ? { error: formatToolsSandboxRefusal(defaultError), tab: "sandbox", refused } : {}),
                ...(sandbox ? { sandbox } : {}),
                title: workflowItems.length ? "Select an agent or a Workflow for the new session" : "Select agent for new session",
                catalog,
                genericItem,
                workflowItems,
                items,
                query: "",
                sort,
                usage,
                // Land somewhere Enter does something useful. First choice is a
                // real agent row; with none visible (no generic, no baked
                // agents, every package closed) fall back to the first CLOSED
                // package, whose Enter opens it. Landing on an open section
                // header — which findIndex's -1 used to do via Math.max — made
                // the very first keystroke collapse the whole list.
                selectedIndex: agentPickerInitialIndex(items),
                previousFocus,
                sessionOptions: options,
                ...(identitySeq !== null ? { identity: { status: "loading", options: [], selectedId: null, error: null, seq: identitySeq } } : {}),
            },
        });
        this.dispatch({ type: "ui/status", text: "Select an agent and press Enter" });
        await Promise.all([this._loadSandboxTabDetail(), ...(identitySeq !== null ? [this._loadPickerIdentities(identitySeq)] : [])]);
    }

    /**
     * Read the identities a new session may bind (listBindableIdentities) into UI state. Returns the normalized list,
     * or null when this transport cannot list them. A failed read keeps the last list and records the error; it throws.
     */
    async refreshBindableIdentities() {
        if (typeof this.transport.listBindableIdentities !== "function") return null;
        try {
            const items = normalizeBindableIdentities(await this.transport.listBindableIdentities());
            this.dispatch({ type: "identities/bindable", items });
            return items;
        } catch (error) {
            this.dispatch({ type: "identities/bindable", error: error?.message || String(error) });
            throw error;
        }
    }

    _nextPickerIdentitySeq() {
        this._pickerIdentitySeq = (this._pickerIdentitySeq || 0) + 1;
        return this._pickerIdentitySeq;
    }

    /** Load the picker's Identity section for load `seq`: the server's list with the default selected, or its error. */
    async _loadPickerIdentities(seq) {
        let identity;
        try {
            const options = await this.refreshBindableIdentities();
            identity = { status: "ready", options, selectedId: initialIdentityId(options), error: null, seq };
        } catch (error) {
            identity = { status: "error", options: [], selectedId: null, error: error?.message || String(error), seq };
        }
        this.dispatch({ type: "ui/modalIdentityState", identity });
    }

    /** Retry in the Identity section: read the list again; nothing is created until a read succeeds. */
    async retrySessionIdentities() {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "sessionAgentPicker" || !modal.identity || typeof this.transport.listBindableIdentities !== "function") return;
        const seq = this._nextPickerIdentitySeq();
        this.dispatch({ type: "ui/modalIdentityState", start: true, identity: { status: "loading", options: [], selectedId: null, error: null, seq } });
        await this._loadPickerIdentities(seq);
    }

    /** Settings "Connected sessions": someone is signed in, the transport lists tokens, and a non-default identity exists. */
    _connectedSessionsAvailable() {
        return Boolean(this.getState().auth?.principal)
            && typeof this.transport.listIdentityTokens === "function"
            && bindableIdentitiesOf(this.getState()).some((row) => !row.default);
    }

    /** Token approvals: someone is signed in, and the deployment offers identity sessions or lists a non-default identity. */
    _identityTokensAvailable() {
        if (this._runAsMeAvailability().enabled) return true;
        return Boolean(this.getState().auth?.principal) && bindableIdentitiesOf(this.getState()).some((row) => !row.default);
    }

    /**
     * Whether the deployment's capability signal offers identity sessions to a signed-in owner (token approvals read
     * it; the new-session picker reads the identity list instead).
     */
    _runAsMeAvailability() {
        const capability = typeof this.transport.getIdentitySessionsCapability === "function"
            ? this.transport.getIdentitySessionsCapability()
            : null;
        let reason = null;
        if (capability === "unavailable") reason = "Unavailable on this deployment";
        else if (capability !== "available") reason = "Availability unknown";
        else if (!this.getState().auth?.principal) reason = "Sign in first";
        return { checked: false, enabled: reason === null, reason };
    }

    /** Choose the new session's identity in the picker; only an identity the highlighted row may use is taken. */
    setSessionIdentity(identityId) {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "sessionAgentPicker" || !modal.identity) return;
        this.dispatch({ type: "ui/modalIdentity", identityId: String(identityId ?? "") });
    }

    /** Keyboard: move to the next (delta 1) or previous (-1) identity the highlighted row may use, wrapping. */
    cycleSessionIdentity(delta = 1) {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "sessionAgentPicker" || !modal.identity) return;
        const options = identityOptionsForSelection(modal.identity, modal.items?.[modal.selectedIndex]);
        const enabled = options.filter((row) => row.enabled);
        if (enabled.length === 0) return;
        const step = delta < 0 ? -1 : 1;
        const current = options.findIndex((row) => row.id === modal.identity.selectedId);
        const start = current >= 0 ? current : (step > 0 ? -1 : options.length);
        for (let i = 1; i <= options.length; i += 1) {
            const candidate = options[(((start + step * i) % options.length) + options.length) % options.length];
            if (candidate.enabled) {
                this.setSessionIdentity(candidate.id);
                return;
            }
        }
    }

    async openNewSessionFlow(options = {}) {
        const sessionPolicy = typeof this.transport.getSessionCreationPolicy === "function"
            ? this.transport.getSessionCreationPolicy()
            : null;
        const allowGeneric = sessionPolicy?.creation?.allowGeneric ?? true;
        if (allowGeneric) {
            const capture = { error: null };
            await this.createSession(options, { _captureError: capture });
            if (defaultSandboxRefused(options, capture.error) && !this.getState().ui.modal) {
                await this.openSessionAgentPicker(options, null, capture.error);
            }
            return;
        }
        if (typeof this.transport.listModels === "function") {
            await this.openModelPicker(options);
            return;
        }
        await this.openSessionAgentPicker(options);
    }

    // previousFocus rides along the whole chain: each step is left on screen
    // until its successor is ready (see openSessionAgentPicker), so a later
    // step cannot read the pre-modal focus back off the state.
    async openReasoningEffortPicker(modelItem, sessionOptions = {}, previousFocusOverride = null) {
        const previousFocus = previousFocusOverride ?? this.getState().ui.focusRegion;
        const supported = normalizeReasoningEfforts(modelItem?.supportedReasoningEfforts);
        const selectedEffort = sessionOptions?.reasoningEffort || resolveDefaultReasoningEffort(modelItem);
        if (!supported.length || !selectedEffort) {
            // No effort step for this model — fall through to the context-tier
            // step, which handles both the new-session and switch-model flows.
            await this.openContextTierPicker(modelItem, sessionOptions, previousFocus);
            return;
        }

        const before = fromStep(this.getState().ui.modal);
        const shownEffort = supported.includes(before?.kept?.reasoningEffort) ? before.kept.reasoningEffort : selectedEffort;
        const items = supported.map((effort) => ({
            id: effort,
            effort,
            label: effort,
            isDefault: selectedEffort === effort,
        }));
        const selectedIndex = Math.max(0, items.findIndex((item) => item.id === shownEffort));
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "reasoningEffortPicker",
                ...before,
                title: sessionOptions?.mode === "switchModel"
                    ? `Switch reasoning for ${modelItem?.modelName || modelItem?.qualifiedName || "model"}`
                    : `Reasoning effort for ${modelItem?.modelName || modelItem?.qualifiedName || "model"}`,
                items,
                selectedIndex,
                previousFocus,
                modelItem,
                sessionOptions,
            },
        });
        this.dispatch({ type: "ui/status", text: "Select a reasoning effort and press Enter" });
    }

    async openContextTierPicker(modelItem, sessionOptions = {}, previousFocusOverride = null) {
        // Context-window tier step of the new-session flow. Only models whose
        // catalog entry declares supportedContextTiers get this picker; all
        // others skip straight to the agent picker. The preselected tier is
        // the catalog default ("default", the smaller window).
        const previousFocus = previousFocusOverride ?? this.getState().ui.focusRegion;
        const supported = normalizeContextTiers(modelItem?.supportedContextTiers);
        const selectedTier = sessionOptions?.contextTier || resolveDefaultContextTier(modelItem);
        if (!supported.length || !selectedTier) {
            // Model declares no context-window tiers — skip straight to applying
            // the switch (switch flow) or to the agent picker (new-session flow).
            if (sessionOptions?.mode === "switchModel") {
                this.dispatch({ type: "ui/modal", modal: null });
                if (previousFocus) {
                    this.setFocus(previousFocus);
                }
                await this.switchSessionModel({ ...sessionOptions, model: modelItem?.id });
                return;
            }
            await this.openSessionAgentPicker(sessionOptions, previousFocus);
            return;
        }

        const before = fromStep(this.getState().ui.modal);
        const shownTier = supported.includes(before?.kept?.contextTier) ? before.kept.contextTier : selectedTier;
        const items = supported.map((tier) => ({
            id: tier,
            tier,
            tokenLimit: modelItem?.contextWindowSizes?.[tier] || null,
            label: formatContextTierLabel(tier, modelItem?.contextWindowSizes?.[tier]),
            isDefault: selectedTier === tier,
        }));
        const selectedIndex = Math.max(0, items.findIndex((item) => item.id === shownTier));
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "contextTierPicker",
                ...before,
                title: `Context window for ${modelItem?.modelName || modelItem?.qualifiedName || "model"}`,
                items,
                selectedIndex,
                previousFocus,
                modelItem,
                sessionOptions,
            },
        });
        this.dispatch({ type: "ui/status", text: "Select a context window and press Enter" });
    }

    /**
     * Reads what the tab "Sandbox" of the create-session dialog offers and calls `show` with each new state: loading, ready or
     * error, or null when this person gets no tab. `force`: also ask when no provider is known, because a default was refused.
     */
    async _readSandboxTab(show, { selection = null, mustChoose = false, force = false } = {}) {
        const isOpen = this.openQuestion("sandboxTab");
        if (typeof this.transport.listToolsSandboxProfiles !== "function") return;
        if (!force && this.syncToolsSandboxCapabilities()?.hasManagedProviders === false) return show(null);
        const wasEnabled = () => this.getState().admin?.sandboxes?.enabled;
        if (wasEnabled() && !force) show({ status: "loading" });
        try {
            // Off: no provider is asked, also for an administrator, whose list of profiles does not depend on the flag.
            const flag = typeof this.transport.getToolsSandboxDefaults === "function"
                ? await this.transport.getToolsSandboxDefaults().catch(() => null)
                : null;
            if (!isOpen()) return;
            if (flag?.enabled === true && !force) show({ status: "loading" });
            const isOff = flag?.enabled === false;
            const sandboxesRead = !isOff && typeof this.transport.listToolsSandboxes === "function"
                ? this.transport.listToolsSandboxes({ includeDeleted: false }) : Promise.resolve(null);
            // Without the flag this list does not matter, and neither does its failure.
            sandboxesRead.catch(() => {});
            const profilesRes = isOff ? flag : await this.transport.listToolsSandboxProfiles();
            if (!isOpen()) return;
            // The server says whether this person turned "Tool sandboxes" on. No answer counts as off.
            this._patchAdminSandboxes({ enabled: profilesRes?.enabled ?? null });
            const sandboxNow = () => this.getState().ui.modal?.sandbox;
            // A choice that the person made while the list was read again counts.
            const chosen = () => selectedSandboxChoice(sandboxNow())?.selection ?? selection;
            if (profilesRes?.enabled !== true) {
                // Turned off after the person saw or named a sandbox: never the Worker without a word.
                const wasThere = force || sandboxNow()?.status === "ready" || (chosen() && chosen().kind !== "null");
                return show(wasThere ? sandboxTabWhenOff(chosen()) : null);
            }
            const sandboxes = (await sandboxesRead)?.sandboxes ?? [];
            if (!isOpen()) return;
            const profiles = Array.isArray(profilesRes.profiles) ? profilesRes.profiles : [];
            const defaults = profilesRes.defaults || { deployment: { kind: "null" }, user: null, effective: { kind: "null" } };
            this._patchAdminSandboxes({ profiles, defaults });
            show(readySandboxTab({ profiles, sandboxes, defaults, selection: chosen(), mustChoose, isChosen: sandboxNow()?.isChosen ?? Boolean(selection) }));
            await this._loadSandboxTabDetail();
        } catch (error) {
            if (!isOpen()) return;
            // After a refusal, the dialog still has the list from before.
            if (this.getState().ui.modal?.sandbox?.status === "ready") return;
            const refusal = formatToolsSandboxRefusal(error);
            // A person whose "Tool sandboxes" flag was off at the last answer gets no tab, not even its error.
            show(wasEnabled() === false || refusal.code === "PORTAL_AUTH_REQUIRED" ? null : { status: "error", error: refusal });
        }
    }

    /** Back in the create-session dialog and in "Switch model": the step before, with every choice kept. */
    backInSessionDialog() {
        const modal = stepBefore(this.getState().ui.modal);
        if (modal) this.dispatch({ type: "ui/modal", modal });
    }

    _patchSandboxTab(sandbox) {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "sessionAgentPicker") return;
        const { sandbox: _before, tab: _tab, ...rest } = modal;
        this.dispatch({ type: "ui/modal", modal: sandbox ? { ...modal, sandbox } : rest });
    }

    /** A dialog that comes back reads what it had not finished reading. `modal.refused`: how to read after a refusal, also with Retry. */
    _resumeSandboxTab() {
        const { sandbox, sessionOptions, refused } = this.getState().ui.modal;
        return sandbox?.status === "ready" ? this._loadSandboxTabDetail()
            : this._readSandboxTab((next) => this._patchSandboxTab(next), { selection: sessionOptions?.toolsSandbox, ...refused });
    }

    retrySandboxTab() {
        this._patchSandboxTab({ status: "loading" });
        return this._resumeSandboxTab();
    }

    /** `tab`: "agent" or "sandbox". */
    showSessionDialogTab(tab) {
        const modal = this.getState().ui.modal;
        if (modal?.type === "sessionAgentPicker" && modal.sandbox) this.dispatch({ type: "ui/modal", modal: { ...modal, tab } });
    }

    async selectSandboxTabChoice(id) {
        const modal = this.getState().ui.modal;
        if (modal?.type !== "sessionAgentPicker" || !modal.sandbox?.choices?.some((choice) => choice.id === id)) return;
        // A refusal of the choice before says nothing about this one.
        const error = isToolsSandboxRefusalCode(modal.error?.code) ? null : modal.error;
        this.dispatch({ type: "ui/modal", modal: { ...modal, error, sandbox: { ...modal.sandbox, selectedId: id, isChosen: true, detail: null } } });
        await this._loadSandboxTabDetail();
    }

    /** The folder, the members and the commands of the selected Shared sandbox. */
    async _loadSandboxTabDetail() {
        const isOpen = this.openQuestion("sandboxTabDetail", { dialog: true });
        const { sandboxId } = selectedSandboxChoice(this.getState().ui.modal?.sandbox) ?? {};
        if (!sandboxId || typeof this.transport.getToolsSandbox !== "function") return;
        const detail = await this.transport.getToolsSandbox(sandboxId)
            .then((value) => ({ value }), (error) => ({ error: formatToolsSandboxRefusal(error) }));
        if (isOpen()) this._patchSandboxTab({ ...this.getState().ui.modal.sandbox, detail });
    }

    /**
     * The model step of the create flow.
     *
     * What it lists is PROVIDERS, one group each, with the models their type
     * offers — so a provider an admin or a user created a minute ago is on
     * the list without anyone restarting anything, and the entry carries its
     * budget state inline ("42% of its Daily limit used", "AT ITS DAILY
     * LIMIT") so the choice is made knowing.
     *
     * An empty namespace REFUSES rather than falling back to the whole
     * catalog: a list of models nothing can pay for is a list of dead ends.
     * A deployment that has no provider operations at all — or one whose
     * provider read failed, which is not the same thing as having none — is
     * a different case and keeps exactly today's behaviour.
     */
    async openModelPicker(sessionOptions = {}) {
        if (typeof this.transport.listModels !== "function") {
            await this.openSessionAgentPicker(sessionOptions);
            return;
        }

        const models = await this.transport.listModels();
        if (!Array.isArray(models) || models.length === 0) {
            this.dispatch({ type: "ui/status", text: "No models available" });
            return;
        }

        const namespace = await this._resolveProviderNamespace();
        const built = namespace?.error
            ? { refusal: namespace.error }
            : namespace
            ? this._buildProviderPickerGroups(namespace, models, sessionOptions)
            : await this._buildCatalogPickerGroups(models, sessionOptions);
        if (built.refusal) {
            this.dispatch({ type: "ui/status", text: built.refusal });
            return;
        }
        const { items, groups, selectedIndex } = built;
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "modelPicker",
                title: sessionOptions?.mode === "switchModel" ? "Switch model for session" : "Select model for new session",
                items,
                groups,
                selectedIndex,
                previousFocus: this.getState().ui.focusRegion,
                sessionOptions,
            },
        });
        this.dispatch({ type: "ui/status", text: "Select a model and press Enter" });
    }

    /**
    * The providers this viewer can spend from, with their limits and the
    * default tuples. Null means the deployment predates runtime-provider
    * APIs. Once those APIs exist, a failed namespace read is authoritative:
    * fail closed rather than offering static type names with no proven
    * credential or ownership.
     */
    async _resolveProviderNamespace() {
        if (typeof this.transport.listProviders !== "function") return null;
        try {
            const [list, status, defaults] = await Promise.all([
                this.transport.listProviders(),
                typeof this.transport.getProviderStatus === "function"
                    ? this.transport.getProviderStatus().catch(() => null)
                    : null,
                typeof this.transport.getDefaults === "function"
                    ? this.transport.getDefaults().catch(() => null)
                    : null,
            ]);
            const providers = Array.isArray(list?.providers) ? list.providers : null;
            if (!providers) return { error: "Runtime provider availability could not be verified. Refresh and try again." };
            return {
                providers,
                status: Array.isArray(status?.providers) ? status.providers : [],
                statusKnown: Array.isArray(status?.providers),
                defaults: defaults || null,
            };
        } catch {
            return { error: "Runtime provider availability could not be verified. Refresh and try again." };
        }
    }

    /**
     * One group per provider, models re-qualified under the provider's own
     * name.
     *
     * The catalog's `providerId` is the TYPE ("azure-openai"); a provider is
     * an instance of that type with a name of its own ("azure-prod"), and a
     * session runs `<provider>:<model>`. A deployment that never created a
     * second instance sees no change at all, because the seed names each
     * provider after the config entry it came from.
     */
    _buildProviderPickerGroups(namespace, models, sessionOptions) {
        const usable = namespace.providers.filter((row) => row.usableByMe !== false);
        if (usable.length === 0) {
            return {
                refusal: "No provider can pay for a session yet — add one of your own, or ask an admin for a shared one.",
            };
        }
        const modelsByType = new Map();
        for (const model of models) {
            const typeId = model?.providerId;
            if (!typeId) continue;
            if (!modelsByType.has(typeId)) modelsByType.set(typeId, []);
            modelsByType.get(typeId).push(model);
        }
        const statusByName = new Map(namespace.status.map((row) => [row.name, row]));
        const now = Date.now();
        // Your own default first, then the cluster's, then your own
        // providers, then the shared ones: what a plain Enter charges should
        // be what the deployment would have chosen anyway.
        const ranked = [...usable].sort((a, b) => {
            const rank = (row) => (row.isMyDefault === true ? 0
                : row.isClusterDefault === true ? 1
                : row.class === "personal" ? 2 : 3);
            return rank(a) - rank(b) || String(a.name).localeCompare(String(b.name));
        });
        const preferredModel = sessionOptions?.model
            || namespace.defaults?.mine?.model
            || namespace.defaults?.cluster?.model
            || (typeof this.transport.getDefaultModel === "function" ? this.transport.getDefaultModel() : undefined);

        const items = [];
        const groups = ranked
            .map((provider) => {
                const room = providerPickerNote(provider, statusByName.get(provider.name) || null, now);
                // A provider with no credential cannot pay for anything. Say
                // so on the row rather than hiding it: the person who has to
                // fix it is often the one looking at the list.
                const disabledReason = provider.hasCredential === false
                    ? `${provider.name} has no credential`
                    : null;
                return {
                    providerId: provider.name,
                    providerType: provider.typeId,
                    providerClass: provider.class,
                    isClusterDefault: provider.isClusterDefault === true,
                    isMyDefault: provider.isMyDefault === true,
                    hasCredential: provider.hasCredential !== false,
                    budgetState: room.state,
                    budgetNote: room.text,
                    models: (modelsByType.get(provider.name) || modelsByType.get(provider.typeId) || []).map((model) => {
                        const qualifiedName = model.providerId === provider.name && model.qualifiedName
                            ? model.qualifiedName
                            : `${provider.name}:${model.modelName}`;
                        const modelDisabledReason = disabledReason
                            || (model.credentialAvailable === false
                                ? `${provider.name} has no usable credential or endpoint`
                                : null);
                        const item = {
                            id: qualifiedName,
                            qualifiedName,
                            modelName: model.modelName || qualifiedName,
                            providerId: provider.name,
                            providerType: provider.typeId,
                            providerClass: provider.class,
                            description: model.description || "",
                            cost: model.cost || null,
                            supportedReasoningEfforts: normalizeReasoningEfforts(model.supportedReasoningEfforts),
                            defaultReasoningEffort: model.defaultReasoningEffort || null,
                            supportedContextTiers: normalizeContextTiers(model.supportedContextTiers),
                            defaultContextTier: model.defaultContextTier || null,
                            contextWindowSizes: model.contextWindowSizes || null,
                            isDefault: preferredModel === qualifiedName,
                            budgetState: room.state,
                            budgetNote: room.text,
                            disabledReason: modelDisabledReason,
                            disabled: Boolean(modelDisabledReason),
                        };
                        items.push(item);
                        return item;
                    }),
                };
            })
            .filter((group) => group.models.length > 0);

        if (items.length === 0) {
            return { refusal: "No provider in your namespace offers a model to run." };
        }
        return { items, groups, selectedIndex: pickerSelectedIndex(items, preferredModel) };
    }

    /**
     * The catalog list, exactly as it was before providers existed. Kept for
    * deployments whose server predates the provider operations. Provider API
    * failures never take this path.
     */
    async _buildCatalogPickerGroups(models, sessionOptions) {
        const defaultModel = typeof this.transport.getDefaultModel === "function"
            ? this.transport.getDefaultModel()
            : undefined;
        const groupedModels = typeof this.transport.getModelsByProvider === "function"
            ? this.transport.getModelsByProvider()
            : groupModelsByProvider(models);
        // Whether the current user has a per-user GitHub Copilot key:
        // true/false when known, null when the transport can't tell (then
        // no model gets disabled — never lock models out on a guess).
        const ghcpUserKeySet = await this._resolveGhcpUserKeySet();
        const items = [];
        const groups = groupedModels
            .map((group) => ({
                providerId: group.providerId,
                providerType: group.type || group.providerType,
                models: (group.models || []).map((model) => {
                    const providerType = model.providerType || group.type || group.providerType;
                    // Copilot models with no worker-level token are unusable
                    // for users who haven't stored their own GitHub key.
                    const ghcpKeyMissing = providerType === "github"
                        && model.credentialAvailable === false
                        && ghcpUserKeySet === false;
                    const item = {
                        id: model.qualifiedName,
                        qualifiedName: model.qualifiedName,
                        modelName: model.modelName || model.qualifiedName,
                        providerId: model.providerId || group.providerId,
                        providerType,
                        description: model.description || "",
                        cost: model.cost || null,
                        supportedReasoningEfforts: normalizeReasoningEfforts(model.supportedReasoningEfforts),
                        defaultReasoningEffort: model.defaultReasoningEffort || null,
                        supportedContextTiers: normalizeContextTiers(model.supportedContextTiers),
                        defaultContextTier: model.defaultContextTier || null,
                        contextWindowSizes: model.contextWindowSizes || null,
                        isDefault: defaultModel === model.qualifiedName,
                        ghcpKeyMissing,
                        disabledReason: ghcpKeyMissing ? "needs GitHub key" : null,
                        disabled: ghcpKeyMissing,
                    };
                    items.push(item);
                    return item;
                }),
            }))
            .filter((group) => group.models.length > 0);

        return {
            items,
            groups,
            selectedIndex: pickerSelectedIndex(items, sessionOptions?.model || defaultModel),
        };
    }

    async _resolveGhcpUserKeySet() {
        // Freshest signal first: the profile the Admin console loaded in this
        // session (updates immediately after the user saves a key there).
        const adminProfile = this.getState().admin?.profile;
        if (typeof adminProfile?.githubCopilotKeySet === "boolean") {
            return adminProfile.githubCopilotKeySet;
        }
        if (typeof this.transport.getCurrentUserProfile !== "function") return null;
        try {
            const profile = await this.transport.getCurrentUserProfile();
            if (profile && typeof profile.githubCopilotKeySet === "boolean") {
                return profile.githubCopilotKeySet;
            }
            // Profile fetch succeeded but no stored flag — a user with no
            // profile row has no key.
            return false;
        } catch {
            return null;
        }
    }

    async openSwitchModelPicker(onApplied = null) {
        // Callers (e.g. the portal Manage modal) can be notified when a switch
        // is actually applied — distinct from cancelling the picker — so they
        // can close/reopen their own chrome accordingly.
        this._onSwitchModelApplied = typeof onApplied === "function" ? onApplied : null;
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        const session = sessionId ? state.sessions.byId[sessionId] || null : null;
        if (!session || session.isGroup) {
            this._onSwitchModelApplied = null;
            this.dispatch({ type: "ui/status", text: "Select a session before switching model" });
            return;
        }
        if (typeof this.transport.setSessionModel !== "function") {
            this._onSwitchModelApplied = null;
            this.dispatch({ type: "ui/status", text: "Model switching is not supported by this transport" });
            return;
        }
        await this.openModelPicker({
            mode: "switchModel",
            sessionId,
            model: session.model || undefined,
            reasoningEffort: session.reasoningEffort || undefined,
        });
    }

    async switchSessionModel(options = {}) {
        const sessionId = options.sessionId || this.getState().sessions.activeSessionId;
        const model = String(options.model || "").trim();
        if (!sessionId || !model) {
            this.dispatch({ type: "ui/status", text: "Select a model before switching" });
            return;
        }
        if (typeof this.transport.setSessionModel !== "function") {
            this.dispatch({ type: "ui/status", text: "Model switching is not supported by this transport" });
            return;
        }
        await this.transport.setSessionModel(sessionId, {
            model,
            ...("reasoningEffort" in options ? { reasoningEffort: options.reasoningEffort ?? null } : {}),
            ...("contextTier" in options ? { contextTier: options.contextTier ?? null } : {}),
            source: "ui",
        });
        const modelLabel = options.reasoningEffort ? `${model}:${options.reasoningEffort}` : model;
        const tierSuffix = options.contextTier ? ` · ${CONTEXT_TIER_LABELS[options.contextTier] || options.contextTier}` : "";
        this.dispatch({ type: "ui/status", text: `Next turn will use ${modelLabel}${tierSuffix}` });
        await this.refreshSessions();
        // Notify a Manage-modal-style caller that the switch was applied (vs
        // cancelled), so it can close rather than reopen.
        const onApplied = this._onSwitchModelApplied;
        this._onSwitchModelApplied = null;
        if (typeof onApplied === "function") onApplied();
    }

    openHelpModal() {
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "help",
                title: "Keybindings",
                selectedIndex: 0,
                previousFocus: this.getState().ui.focusRegion,
            },
        });
        this.dispatch({ type: "ui/status", text: "Keybindings — ? or Esc to close" });
    }

    /** Choose one loaded execution for a workflow state in the portal view. */
    selectWorkflowExecution(sessionId, selection) {
        if (!sessionId || this.getState().sessions.byId[sessionId]?.sessionKind !== "workflow") return;
        const valid = selection === null || (selection !== null && typeof selection === "object" && typeof selection.executionId === "string"
            && selection.executionId !== "" && typeof selection.stateId === "string" && (selection.runId === null || typeof selection.runId === "string"));
        if (!valid) return;
        const bound = selection === null ? {} : {
            ...(selection.parallelExecutionId === null || typeof selection.parallelExecutionId === "string" ? { parallelExecutionId: selection.parallelExecutionId } : {}),
            ...(selection.branchIndex === null || Number.isSafeInteger(selection.branchIndex) ? { branchIndex: selection.branchIndex } : {}),
        };
        this.dispatch({ type: "ui/workflowView", sessionId, view: { selectedExecution: selection === null ? null
            : { runId: selection.runId, stateId: selection.stateId, executionId: selection.executionId, ...bound } } });
    }

    /**
     * Human input to a workflow agent state's subtree: read what a person may
     * send to `sessionId` from the server once per session (its lineage never
     * changes) and record it (`ui.workflowInputPolicies`), so the composer is
     * read-only where the server refuses input. The server decides via
     * `getWorkflowInputPolicy` (direct transport) or `getSessionAccess` (Web API).
     * Only a session that may be in such a subtree by its loaded ancestry is
     * asked about (`workflowInputPolicyApplies`): a root session, an ordinary
     * agent tree, and a workflow session never are. While it is asked, and after
     * a read that failed or answered something unreadable, the session's check
     * is "checking" or "failed" (`selectWorkflowInputCheck`). Never throws.
     */
    async ensureWorkflowInputPolicy(sessionId) {
        const state = this.getState();
        if (!sessionId || state.ui.workflowInputPolicies?.[sessionId]) return state.ui.workflowInputPolicies?.[sessionId] ?? null;
        if (!workflowInputPolicyApplies(state, sessionId)) return null;
        const read = typeof this.transport?.getWorkflowInputPolicy === "function"
            ? () => this.transport.getWorkflowInputPolicy(sessionId)
            : typeof this.transport?.getSessionAccess === "function" ? () => this.transport.getSessionAccess(sessionId) : null;
        if (!read) return null;
        if (!this.workflowInputPolicyReads) this.workflowInputPolicyReads = new Map();
        if (this.workflowInputPolicyReads.has(sessionId)) return this.workflowInputPolicyReads.get(sessionId);
        this.dispatch({ type: "ui/workflowInputCheck", sessionId, phase: "checking" });
        const request = (async () => {
            try {
                const policy = normalizeWorkflowInputPolicy(await read());
                if (policy) this.dispatch({ type: "ui/workflowInputPolicy", sessionId, policy });
                this.dispatch({ type: "ui/workflowInputCheck", sessionId, phase: policy ? null : "failed" });
                return policy;
            } catch {
                this.dispatch({ type: "ui/workflowInputCheck", sessionId, phase: "failed" });
                return null;
            } finally {
                this.workflowInputPolicyReads.delete(sessionId);
            }
        })();
        this.workflowInputPolicyReads.set(sessionId, request);
        return request;
    }

    /**
     * Human input on the web surfaces (design 03; T116 on the portal, deep links, MoA panels and Mobile Zen): record
     * the refusal that the session access the Web API reported for `sessionId` (getSessionAccess, which the portal
     * reads for its composer), so this controller's prompt, answer, steer and canvas-action paths refuse that session
     * too, not only its hidden composer. The server includes canSendPrompt only to refuse it, and a session's lineage
     * never changes, so a refusal is kept (the same one read again changes nothing); an access that refuses nothing,
     * or that is for another session, records nothing. Reads nothing. Returns the recorded policy, or null. Never
     * throws.
     */
    recordWorkflowInputAccess(sessionId, access) {
        if (!sessionId || !access || typeof access !== "object" || access.canSendPrompt !== false) return null;
        if (access.sessionId !== undefined && access.sessionId !== sessionId) return null;
        const policy = normalizeWorkflowInputPolicy(access);
        if (!policy) return null;
        const recorded = this.getState().ui.workflowInputPolicies?.[sessionId];
        if (recorded && Object.keys(policy).every(key => recorded[key] === policy[key])) return recorded;
        this.dispatch({ type: "ui/workflowInputPolicy", sessionId, policy });
        return policy;
    }

    openThemePicker() {
        // listThemes() is already ordered by group then label, so the picker
        // renders a heading wherever `group` changes rather than re-sorting.
        // The list itself stays FLAT: headings are drawn between rows, never
        // as rows, so selectedIndex keeps addressing themes and arrow-key
        // navigation never lands on a heading.
        const themes = listThemes().map((theme) => ({
            id: theme.id,
            label: theme.label,
            description: theme.description,
            group: theme.group,
            page: theme.page,
            terminal: theme.terminal,
            palette: theme.palette,
        }));
        if (themes.length === 0) {
            this.dispatch({ type: "ui/status", text: "No themes available" });
            return;
        }

        const currentThemeId = this.getState().ui.themeId;
        const selectedIndex = Math.max(0, themes.findIndex((theme) => theme.id === currentThemeId));
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "themePicker",
                title: "Theme Picker",
                items: themes,
                selectedIndex,
                previousFocus: this.getState().ui.focusRegion,
                currentThemeId,
            },
        });
        this.dispatch({ type: "ui/status", text: "Select a theme and press Enter" });
    }

    getPromptDraftSessionId() {
        const promptAttachmentSessionId = this.getPromptAttachments()[0]?.sessionId || null;
        return promptAttachmentSessionId || this.getState().sessions.activeSessionId || null;
    }

    openArtifactUploadModal() {
        if (typeof this.transport.uploadArtifactFromPath !== "function") {
            this.dispatch({ type: "ui/status", text: "Artifact upload is not supported by this transport" });
            return;
        }

        const state = this.getState();
        const sessionId = this.getPromptDraftSessionId();
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "artifactUpload",
                title: sessionId
                    ? `Upload Artifact (${shortSessionIdValue(sessionId)})`
                    : "Upload Artifact",
                sessionId,
                previousFocus: state.ui.focusRegion,
                value: "",
                cursorIndex: 0,
            },
        });
        this.dispatch({
            type: "ui/status",
            text: sessionId
                ? "Paste a local file path and press Enter to upload it into this session's artifacts"
                : "Paste a local file path and press Enter to upload it; a new session will be created if needed",
        });
    }

    updateArtifactUploadModal(updater) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return null;
        const nextModal = typeof updater === "function" ? updater(modal) : updater;
        if (!nextModal) return null;
        this.dispatch({
            type: "ui/modal",
            modal: {
                ...modal,
                ...nextModal,
            },
        });
        return this.getState().ui.modal;
    }

    setArtifactUploadValue(value, cursorIndex = String(value || "").length) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        const safeValue = String(value || "").replace(/\r?\n/g, "");
        const safeCursor = clampPromptCursor(safeValue, cursorIndex);
        this.updateArtifactUploadModal({
            value: safeValue,
            cursorIndex: safeCursor,
        });
    }

    insertArtifactUploadText(text) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        const next = insertPromptTextAtCursor(modal.value || "", modal.cursorIndex || 0, String(text || "").replace(/\r?\n/g, ""));
        this.setArtifactUploadValue(next.prompt, next.cursor);
    }

    deleteArtifactUploadChar() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        const next = deletePromptCharBackward(modal.value || "", modal.cursorIndex || 0);
        this.setArtifactUploadValue(next.prompt, next.cursor);
    }

    moveArtifactUploadCursor(delta) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        this.setArtifactUploadValue(modal.value || "", clampPromptCursor(modal.value || "", (modal.cursorIndex || 0) + delta));
    }

    moveArtifactUploadCursorToBoundary(kind) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        this.setArtifactUploadValue(modal.value || "", kind === "start" ? 0 : String(modal.value || "").length);
    }

    captureComposerDraftOwnership() {
        const state = this.getState();
        return {
            activeSessionId: state.sessions.activeSessionId || null,
            selectionRevision: Number(state.sessions.selectionRevision) || 0,
            draft: {
                prompt: String(state.ui.prompt || ""),
                promptCursor: state.ui.promptCursor,
                attachments: this.getPromptAttachments(),
            },
        };
    }

    updateComposerDefaultDraftOwnership() {
        if (!this._composerDefaultDraftOwnership) return;
        const state = this.getState();
        if ((Number(state.sessions.selectionRevision) || 0)
            !== this._composerDefaultDraftOwnership.selectionRevision) {
            this._composerDefaultDraftOwnership.departed = true;
        }
        if (this._composerDefaultDraftOwnership.departed || state.sessions.activeSessionId) return;
        this._composerDefaultDraftOwnership.draft = {
            prompt: String(state.ui.prompt || ""),
            promptCursor: state.ui.promptCursor,
            attachments: this.getPromptAttachments(),
        };
    }

    resolveComposerDraftOwnership(ownership) {
        const state = this.getState();
        const unchanged = (state.sessions.activeSessionId || null) === ownership.activeSessionId
            && (Number(state.sessions.selectionRevision) || 0) === ownership.selectionRevision;
        if (!unchanged) return ownership.draft;
        return {
            prompt: String(state.ui.prompt || ""),
            promptCursor: state.ui.promptCursor,
            attachments: this.getPromptAttachments(),
        };
    }

    resolvePromptDraftForSession(sessionId, ownership) {
        const state = this.getState();
        if (state.sessions.activeSessionId === sessionId) {
            return {
                prompt: String(state.ui.prompt || ""),
                promptCursor: state.ui.promptCursor,
                attachments: this.getPromptAttachments(),
            };
        }
        const stored = state.ui.promptDraftBySession?.[sessionId];
        if (stored) {
            return {
                prompt: String(stored.prompt || ""),
                promptCursor: stored.promptCursor,
                attachments: Array.isArray(stored.attachments) ? stored.attachments.filter(Boolean) : [],
            };
        }
        return ownership.draft;
    }

    clearSentPromptDraft(sessionId, sentDraft) {
        const state = this.getState();
        const sentAttachments = new Set(sentDraft.attachments || []);
        if (state.sessions.activeSessionId === sessionId) {
            if (state.ui.prompt === sentDraft.prompt) this.setPrompt("", 0);
            this.setPromptAttachments(this.getPromptAttachments()
                .filter((attachment) => !sentAttachments.has(attachment)));
            return;
        }
        const stored = state.ui.promptDraftBySession?.[sessionId];
        if (!stored) return;
        this.dispatch({
            type: "ui/promptDraft",
            sessionId,
            prompt: stored.prompt === sentDraft.prompt ? "" : stored.prompt,
            promptCursor: stored.prompt === sentDraft.prompt ? 0 : stored.promptCursor,
            attachments: (stored.attachments || [])
                .filter((attachment) => !sentAttachments.has(attachment)),
        });
    }

    restorePromptDraft(sessionId, draft) {
        const state = this.getState();
        const current = state.sessions.activeSessionId === sessionId
            ? {
                prompt: state.ui.prompt,
                promptCursor: state.ui.promptCursor,
                attachments: this.getPromptAttachments(),
            }
            : state.ui.promptDraftBySession?.[sessionId];
        if (current?.prompt || current?.attachments?.length) return;
        this.dispatch({
            type: "ui/promptDraft",
            sessionId,
            prompt: draft.prompt,
            promptCursor: draft.promptCursor,
            attachments: draft.attachments,
        });
    }

    async ensureComposerDefaultSessionId() {
        const activeSessionId = this.getState().sessions.activeSessionId;
        if (activeSessionId) return activeSessionId;

        if (!this._composerDefaultSessionPromise) {
            const ownership = this.captureComposerDraftOwnership();
            this._composerDefaultDraftOwnership = ownership;
            this.dispatch({ type: "ui/status", text: "Creating a session..." });
            this._composerDefaultSessionPromise = (async () => {
                try {
                    const requestOptions = this.applyActiveGroupDefault({});
                    const created = await this.transport.createSession(requestOptions);
                    if (!created?.sessionId) throw new Error("Could not create a session");
                    this._composerDefaultTargetSessionId = created.sessionId;
                    // Attach may join a Send-initiated create after Send is
                    // already awaiting this promise. Move the synchronous
                    // no-session gate before the promise can resolve so every
                    // waiter observes it on the created target.
                    this.transferPromptUploads(COMPOSER_UPLOAD_INTENT_SESSION_ID, created.sessionId);
                    await this.placeCreatedSessionInGroup(created, requestOptions.groupId ?? null);
                    const initialPromptDraft = this.resolveComposerDraftOwnership(ownership);
                    await this.openCreatedSession(created, {
                        ...requestOptions,
                        initialPromptDraft,
                    });
                    return created.sessionId;
                } catch (error) {
                    this.dispatch({ type: "ui/status", text: error?.message || String(error) || "Failed to create session" });
                    throw error;
                } finally {
                    this._composerDefaultSessionPromise = null;
                    this._composerDefaultDraftOwnership = null;
                    this._composerDefaultTargetSessionId = null;
                }
            })();
        }
        return this._composerDefaultSessionPromise;
    }

    async ensurePromptAttachmentSessionId() {
        const existingAttachmentSessionId = this.getPromptAttachments()[0]?.sessionId || null;
        if (existingAttachmentSessionId) {
            if (this.getState().sessions.activeSessionId !== existingAttachmentSessionId) {
                await this.loadSession(existingAttachmentSessionId);
            }
            return existingAttachmentSessionId;
        }

        return this.ensureComposerDefaultSessionId();
    }

    /**
     * Reveal an artifact in the Files tab with its preview loaded.
     *
     * The entry point for artifact links in the chat transcript: the chat only
     * ever offered "download", which is the wrong verb for a patch you want to
     * READ. Switches the inspector to Files, selects the artifact, and warms
     * the preview so the pane is populated by the time it renders.
     */
    async revealArtifact(sessionId, filename, {
        force = true,
        fullscreen = false,
        pane = false,
        preserveSession = false,
        origin = "chat",
    } = {}) {
        const resolvedSessionId = sessionId || this.getState().sessions.activeSessionId;
        const name = String(filename || "").trim();
        if (!resolvedSessionId || !name) return false;

        // Capture the list's current selection, phone pane, and inspector tab
        // BEFORE we move anything, so backing out of a chat-opened preview
        // leaves the artifact list and Diagnostics tab untouched.
        const priorState = this.getState();
        this.dispatch({
            type: "files/previewOrigin",
            origin,
            restoreArtifactId: origin === "chat" ? (priorState.files.selectedArtifactId || null) : null,
            restoreMobilePane: origin === "chat" && this.mobileView ? (this.mobileView.get?.() || "workspace") : null,
            restoreInspectorTab: origin === "chat" && !pane ? (priorState.ui.inspectorTab || null) : null,
        });

        if (!preserveSession && this.getState().sessions.activeSessionId !== resolvedSessionId) {
            await this.loadSession(resolvedSessionId).catch(() => null);
        }
        // The reader REPLACES the inspector, so it has no business changing
        // which inspector tab is selected. Switching to Files here meant that
        // opening an artifact from a session you were watching on the Sequence
        // tab silently reassigned that tab, and ✕ dropped you on a file list
        // you never opened. Leaving it alone makes ✕ restore the tab for free,
        // with no state to capture. The non-pane paths still need Files,
        // because there the inspector IS the preview.
        if (!pane) this.dispatch({ type: "ui/inspectorTab", inspectorTab: "files" });
        // The takeover pane is its own focus surface and, unlike the inspector,
        // it is what the user is looking at — so it must NOT steal focus to the
        // artifact list underneath. Chat keeps focus, which is the point: you
        // followed a link from the transcript and should still be able to type.
        if (pane) {
            // Whether the column was already collapsed is read HERE rather than
            // taken from the caller, so every entry point — a chat card, a deep
            // link, an agent's show_artifact — gets the same answer.
            //
            // And if it WAS collapsed, the column has to be opened: rendering
            // the reader into a zero-width track produced a pane that existed
            // in the DOM, reported itself open, and could not be seen. Closing
            // collapses it again, so the detour is invisible.
            const wasHidden = Boolean(this.getCurrentLayout()?.rightHidden);
            if (wasHidden) this.expandRightColumn();
            this.dispatch({ type: "files/pane", open: true, restoresToHidden: wasHidden });
        } else if (!fullscreen || !this.mobileView) {
            // Focus the inspector on host and desktop web so Esc / v / j / k
            // drive the fullscreen or inline Files preview. Skip only for a
            // phone overlay (this.mobileView present), where inspector focus
            // switches mobilePane away from chat onto the Files list.
            this.setFocus("inspector");
        }
        await this.ensureFilesForSession(resolvedSessionId, { force }).catch(() => null);
        this.dispatch({ type: "files/select", sessionId: resolvedSessionId, filename: name });
        await this.ensureFilePreview(resolvedSessionId, name, { force }).catch(() => null);
        if (fullscreen) this.dispatch({ type: "files/fullscreen", fullscreen: true });
        return true;
    }

    /**
     * Close the artifact takeover pane, restoring the right column.
     *
     * Restores the inspector/activity split it replaced — unless the column was
     * already collapsed when the pane opened, in which case it collapses again.
     * Opening a reader must not become a way to un-hide panes the user had
     * deliberately resized away.
     */
    async closeArtifactPane() {
        const restoresToHidden = this.getState().files.paneRestoresToHidden;
        this.dispatch({ type: "files/pane", open: false });
        this.dispatch({ type: "files/fullscreen", fullscreen: false });
        // Selection is deliberately left alone: the artifact stays selected in
        // the Files list, so reopening the column shows what you were reading
        // rather than an empty preview.
        this.dispatch({ type: "files/previewOrigin", origin: null });
        if (restoresToHidden) this.collapseRightColumn();
        this.dispatch({ type: "ui/focus", focusRegion: FOCUS_REGIONS.CHAT });
        return { collapsedRightColumn: Boolean(restoresToHidden) };
    }

    /**
     * Drive the left/right split far enough right that the layout's own
     * collapse rule hides the right column.
     *
     * Expressed as a paneAdjust rather than a new "hidden" flag so there stays
     * exactly one source of truth for column width — the same number the
     * resizer writes. A second flag would let the two disagree.
     */
    /** Return the left/right split to its default, un-collapsing the column. */
    expandRightColumn() {
        this.dispatch({ type: "ui/paneAdjust", paneAdjust: 0 });
        const nextLayout = this.getCurrentLayout({ paneAdjust: 0 });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) this.setFocus(safeFocus);
    }

    collapseRightColumn() {
        const layoutState = this.getState().ui.layout || {};
        const totalWidth = layoutState.viewportWidth ?? 120;
        const baseLeftWidth = Math.floor(totalWidth * DEFAULT_LEFT_PANE_RATIO);
        // One past the threshold: `<=` collapses, so land strictly inside it.
        const paneAdjust = totalWidth - COLLAPSE_RIGHT_THRESHOLD - baseLeftWidth;
        this.dispatch({ type: "ui/paneAdjust", paneAdjust });
        const nextLayout = this.getCurrentLayout({ paneAdjust });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) this.setFocus(safeFocus);
    }

    /**
     * Leave the artifact preview, returning wherever the user came FROM.
     *
     * A chat-opened preview backs out to the chat pane and restores the list's
     * previous selection — following a link from the transcript must not
     * reorganize the Files tab behind the user's back. A list-opened preview
     * just drops out of full screen and stays on the list.
     */
    async closeArtifactPreview() {
        const state = this.getState();
        const origin = state.files.previewOrigin;
        this.dispatch({ type: "files/fullscreen", fullscreen: false });

        if (origin !== "chat") {
            this.dispatch({ type: "files/previewOrigin", origin: null });
            this.setFocus(FOCUS_REGIONS.INSPECTOR);
            return;
        }

        const restoreId = state.files.restoreArtifactId;
        const restoreMobilePane = state.files.restoreMobilePane || "workspace";
        const restoreInspectorTab = state.files.restoreInspectorTab;
        if (restoreId) {
            const slash = String(restoreId).indexOf("/");
            if (slash > 0) {
                this.dispatch({
                    type: "files/select",
                    sessionId: restoreId.slice(0, slash),
                    filename: restoreId.slice(slash + 1),
                });
            }
        } else {
            this.dispatch({ type: "files/select", sessionId: null, filename: null });
        }
        if (restoreInspectorTab && restoreInspectorTab !== state.ui.inspectorTab) {
            this.dispatch({ type: "ui/inspectorTab", inspectorTab: restoreInspectorTab });
        }
        this.dispatch({ type: "files/previewOrigin", origin: null });
        if (this.mobileView && this.mobileView.get?.() !== restoreMobilePane) {
            this.mobileView.set(restoreMobilePane);
        }
        // Dispatch the focus DIRECTLY rather than via setFocus: that runs the
        // region through normalizeFocusRegion, which falls back to order[0]
        // when the region is missing from the current layout's focus order —
        // so "chat" was being clamped to the inspector and back-from-chat
        // landed on the artifact list instead of the transcript.
        this.dispatch({ type: "ui/focus", focusRegion: FOCUS_REGIONS.CHAT });
    }

    /**
     * Step the preview to the next/previous artifact. Never wraps.
     *
     * A chat-opened preview walks the CONVERSATION order — the order the work
     * happened in — while a list-opened one walks the Files list order, which
     * is sorted for browsing. Same buttons, two sequences, chosen by origin.
     */
    async stepArtifactPreview(delta) {
        const state = this.getState();
        if (state.files.previewOrigin !== "chat") {
            await this.moveFileSelection(delta);
            return;
        }
        const ordered = selectChatOrderedArtifactIds(state);
        if (ordered.length === 0) {
            await this.moveFileSelection(delta);
            return;
        }
        const currentIndex = ordered.indexOf(state.files.selectedArtifactId);
        // Unknown current position: start from whichever end we are heading in
        // from, rather than silently doing nothing.
        const from = currentIndex >= 0 ? currentIndex : (delta > 0 ? -1 : ordered.length);
        const nextIndex = from + (delta > 0 ? 1 : -1);
        if (nextIndex < 0 || nextIndex >= ordered.length) return;   // no wraparound
        const nextId = ordered[nextIndex];
        const slash = nextId.indexOf("/");
        if (slash <= 0) return;
        const sessionId = nextId.slice(0, slash);
        const filename = nextId.slice(slash + 1);
        this.dispatch({ type: "files/select", sessionId, filename });
        await this.ensureFilePreview(sessionId, filename).catch(() => {});
    }

    /** Can the preview step in this direction? Drives arrow disabled state. */
    canStepArtifactPreview(delta) {
        const state = this.getState();
        const ordered = state.files.previewOrigin === "chat"
            ? selectChatOrderedArtifactIds(state)
            : selectFileBrowserItems(state).map((item) => item.id);
        if (ordered.length === 0) return false;
        const i = ordered.indexOf(state.files.selectedArtifactId);
        if (i < 0) return true;
        return delta > 0 ? i < ordered.length - 1 : i > 0;
    }

    async finalizeArtifactUpload(upload, { sessionId = null, suppressStatus = false } = {}) {
        const resolvedSessionId = sessionId || upload?.sessionId || await this.ensurePromptAttachmentSessionId();
        if (!resolvedSessionId || !upload?.filename) {
            throw new Error("Upload did not return a session id and filename");
        }
        if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) return null;

        if (this.getState().sessions.activeSessionId !== resolvedSessionId) {
            await this.loadSession(resolvedSessionId);
        }

        await this.ensureFilesForSession(resolvedSessionId, { force: true }).catch(() => null);
        this.dispatch({
            type: "files/select",
            sessionId: resolvedSessionId,
            filename: upload.filename,
        });
        await this.ensureFilePreview(resolvedSessionId, upload.filename, { force: true }).catch(() => null);

        if (!suppressStatus) {
            this.dispatch({
                type: "ui/status",
                text: `Uploaded ${upload.filename}`,
            });
        }

        return {
            sessionId: resolvedSessionId,
            filename: upload.filename,
        };
    }

    async applyUploadedPromptAttachment(upload, {
        sessionId = null,
        suppressStatus = false,
        activateSession = true,
    } = {}) {
        const resolvedSessionId = sessionId || upload?.sessionId || await this.ensurePromptAttachmentSessionId();
        if (!resolvedSessionId || !upload?.filename) {
            throw new Error("Upload did not return a session id and filename");
        }

        if (activateSession && this.getState().sessions.activeSessionId !== resolvedSessionId) {
            await this.loadSession(resolvedSessionId);
        }

        const state = this.getState();
        const active = state.sessions.activeSessionId === resolvedSessionId;
        const promptEdit = active ? this.getPromptEditSessionMatch(resolvedSessionId) : null;
        const storedDraft = state.ui.promptDraftBySession?.[resolvedSessionId] || null;
        const nextDraft = attachUploadToPromptDraft({
            prompt: promptEdit
                ? promptEdit.draftPrompt
                : active ? state.ui.prompt : storedDraft?.prompt,
            cursor: promptEdit
                ? promptEdit.draftCursor
                : active ? state.ui.promptCursor : storedDraft?.promptCursor,
            attachments: promptEdit
                ? promptEdit.draftAttachments
                : active ? this.getPromptAttachments() : storedDraft?.attachments,
        }, upload, resolvedSessionId);
        if (promptEdit) {
            this.dispatch({
                type: "ui/promptEdit",
                promptEdit: {
                    ...promptEdit,
                    draftPrompt: nextDraft.prompt,
                    draftCursor: nextDraft.cursor,
                    draftAttachments: nextDraft.attachments,
                },
            });
        } else {
            this.dispatch({
                type: "ui/promptDraft",
                sessionId: resolvedSessionId,
                prompt: nextDraft.prompt,
                promptCursor: nextDraft.cursor,
                attachments: nextDraft.attachments,
            });
        }

        await this.ensureFilesForSession(resolvedSessionId, { force: true }).catch(() => null);
        if (active) {
            this.dispatch({
                type: "files/select",
                sessionId: resolvedSessionId,
                filename: upload.filename,
            });
            if (this.getState().ui.inspectorTab === "files") {
                await this.ensureFilePreview(resolvedSessionId, upload.filename, { force: true }).catch(() => null);
            }
            this.setFocus(FOCUS_REGIONS.PROMPT);
        }

        if (!suppressStatus) {
            this.setSessionStatus(
                resolvedSessionId,
                nextDraft.existingAttachmentIndex >= 0
                    ? `Re-attached ${upload.filename}`
                    : `Attached ${upload.filename}`,
            );
        }

        return {
            sessionId: resolvedSessionId,
            existingAttachmentIndex: nextDraft.existingAttachmentIndex,
            token: nextDraft.token,
        };
    }

    async uploadArtifactFiles(files = [], { sessionId = null } = {}) {
        const fileList = Array.isArray(files)
            ? files.filter((file) => file && typeof file.name === "string")
            : [];
        if (fileList.length === 0) {
            this.dispatch({ type: "ui/status", text: "No files selected" });
            return [];
        }
        if (typeof this.transport.uploadArtifactFromFile !== "function") {
            this.dispatch({ type: "ui/status", text: "Browser file uploads are not supported by this transport" });
            return [];
        }

        this.dispatch({
            type: "ui/status",
            text: fileList.length === 1
                ? `Uploading ${fileList[0].name}...`
                : `Uploading ${fileList.length} artifact files...`,
        });

        const resolvedSessionId = sessionId || await this.ensurePromptAttachmentSessionId();
        const uploads = [];
        let failures = 0;
        let lastError = null;

        for (const file of fileList) {
            try {
                const upload = await this.transport.uploadArtifactFromFile(resolvedSessionId, file);
                uploads.push(upload);
                await this.finalizeArtifactUpload(upload, { sessionId: resolvedSessionId, suppressStatus: true });
            } catch (error) {
                failures += 1;
                lastError = error;
            }
        }

        if (uploads.length > 0) {
            this.dispatch({
                type: "ui/status",
                text: failures > 0
                    ? `Uploaded ${uploads.length}/${fileList.length} file(s); last error: ${lastError?.message || String(lastError)}`
                    : uploads.length === 1
                        ? `Uploaded ${uploads[0].filename}`
                        : `Uploaded ${uploads.length} files`,
            });
        } else if (lastError) {
            this.dispatch({
                type: "ui/status",
                text: `Upload failed: ${lastError?.message || String(lastError)}`,
            });
        }

        return uploads;
    }

    async uploadPromptAttachmentFiles(files = [], { rejectedImages = [] } = {}) {
        const fileList = Array.isArray(files)
            ? files.filter((file) => file && typeof file.name === "string")
            : [];
        if (fileList.length === 0) {
            this.dispatch({ type: "ui/status", text: "No files selected" });
            return [];
        }
        if (typeof this.transport.uploadPromptArtifactFromFile !== "function") {
            this.dispatch({ type: "ui/status", text: "Collision-safe composer file uploads are not supported by this transport" });
            return [];
        }

        const entryState = this.getState();
        const entrySessionId = this.getPromptDraftSessionId();
        if (entrySessionId && this.getPromptEditSessionMatch(entrySessionId)) {
            this.setSessionStatus(
                entrySessionId,
                "Finish editing the selected queued message before attaching files",
            );
            return [];
        }

        // This is deliberately synchronous and precedes every await. A send or
        // queued-message edit racing first-session creation must see the intent.
        let intentSessionId = entrySessionId
            || this._composerDefaultTargetSessionId
            || COMPOSER_UPLOAD_INTENT_SESSION_ID;
        let generation = this.beginPromptUpload(intentSessionId, fileList.length, "artifact");
        let resolvedSessionId = null;
        let sourceSelectionRevision = entrySessionId
            ? Number(entryState.sessions.selectionRevision) || 0
            : null;
        let plans = [];
        const attached = [];
        const failures = [];
        try {
            resolvedSessionId = await this.ensurePromptAttachmentSessionId();
            if (intentSessionId === COMPOSER_UPLOAD_INTENT_SESSION_ID) {
                const transferred = this.getState().ui.promptUploads?.[resolvedSessionId]
                    ?.generations?.[generation];
                if (transferred) {
                    intentSessionId = resolvedSessionId;
                } else {
                    this.endPromptUpload(intentSessionId, generation);
                    intentSessionId = resolvedSessionId;
                    generation = this.beginPromptUpload(intentSessionId, fileList.length, "artifact");
                }
            }
            if (sourceSelectionRevision == null) {
                sourceSelectionRevision = Number(this.getState().sessions.selectionRevision) || 0;
            }
            if (this.getPromptEditSessionMatch(resolvedSessionId)) {
                this.setSessionStatus(
                    resolvedSessionId,
                    "Finish editing the selected queued message before attaching files",
                );
                return [];
            }
            this.setSessionStatus(
                resolvedSessionId,
                fileList.length === 1
                    ? `Uploading ${fileList[0].name}...`
                    : `Uploading ${fileList.length} attachments...`,
            );
            if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) return [];
            plans = await this.reservePromptArtifactFilenames(resolvedSessionId, fileList);
            if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) return [];

            for (const [index, plan] of plans.entries()) {
                if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) break;
                if (this.getState().sessions.activeSessionId !== resolvedSessionId
                    || (Number(this.getState().sessions.selectionRevision) || 0) !== sourceSelectionRevision) {
                    for (const skipped of plans.slice(index)) {
                        this.releasePromptArtifactFilename(resolvedSessionId, skipped.filename);
                        failures.push({
                            name: skipped.file.name,
                            message: "not uploaded because the active session changed",
                        });
                    }
                    break;
                }

                const uploadMethod = this.transport.uploadPromptArtifactFromFile;
                let upload = null;
                for (let attempt = 1; attempt <= PROMPT_ARTIFACT_UPLOAD_MAX_ATTEMPTS; attempt += 1) {
                    if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) break;
                    try {
                        upload = await uploadMethod.call(
                            this.transport,
                            resolvedSessionId,
                            plan.file,
                            plan.filename,
                        );
                        if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) {
                            this.releasePromptArtifactFilename(resolvedSessionId, plan.filename);
                            upload = null;
                            break;
                        }
                        // The create-only write succeeded. Keep the name known
                        // even if local prompt finalization subsequently fails.
                        this.releasePromptArtifactFilename(resolvedSessionId, plan.filename, { committed: true });
                        if (upload?.filename && upload.filename !== plan.filename) {
                            this.releasePromptArtifactFilename(resolvedSessionId, upload.filename, { committed: true });
                        }
                        break;
                    } catch (error) {
                        if (this.getState().sessions.goneIds?.includes(resolvedSessionId)) {
                            this.releasePromptArtifactFilename(resolvedSessionId, plan.filename);
                            break;
                        }
                        if (isArtifactAlreadyExistsError(error)) {
                            // A conflict proves this exact case-sensitive name
                            // exists. Release our reservation, remember it, and
                            // try the next suffix — never overwrite it.
                            this.releasePromptArtifactFilename(resolvedSessionId, plan.filename, { committed: true });
                            if (attempt < PROMPT_ARTIFACT_UPLOAD_MAX_ATTEMPTS) {
                                plan.filename = this.reserveNextPromptArtifactFilename(
                                    resolvedSessionId,
                                    plan.file.name,
                                );
                                continue;
                            }
                        } else {
                            this.releasePromptArtifactFilename(resolvedSessionId, plan.filename);
                        }
                        failures.push({
                            name: plan.file.name,
                            message: error?.message || String(error),
                        });
                        break;
                    }
                }

                if (upload) {
                    try {
                        const applied = await this.applyUploadedPromptAttachment(upload, {
                            sessionId: resolvedSessionId,
                            suppressStatus: true,
                            activateSession: false,
                        });
                        if (applied) attached.push(upload);
                    } catch (error) {
                        failures.push({
                            name: plan.file.name,
                            message: error?.message || String(error),
                        });
                    }
                }

                if ((this.getState().sessions.activeSessionId !== resolvedSessionId
                    || (Number(this.getState().sessions.selectionRevision) || 0) !== sourceSelectionRevision)
                    && index < plans.length - 1) {
                    for (const skipped of plans.slice(index + 1)) {
                        this.releasePromptArtifactFilename(resolvedSessionId, skipped.filename);
                        failures.push({
                            name: skipped.file.name,
                            message: "not uploaded because the active session changed",
                        });
                    }
                    break;
                }
            }
        } catch (error) {
            failures.push({
                name: fileList[0]?.name || "attachment",
                message: error?.message || String(error),
            });
        } finally {
            for (const plan of plans) {
                this.releasePromptArtifactFilename(resolvedSessionId, plan.filename);
            }
            this.endPromptUpload(intentSessionId, generation);
        }
        if (resolvedSessionId && this.getState().sessions.goneIds?.includes(resolvedSessionId)) {
            return [];
        }

        const statusParts = [];
        if (failures.length > 0) {
            const failureText = failures.map((failure) => `${failure.name}: ${failure.message}`).join("; ");
            statusParts.push(attached.length > 0
                ? `Attached ${attached.length}/${fileList.length} file(s); failed: ${failureText}`
                : `Attachment upload failed: ${failureText}`);
        } else {
            statusParts.push(attached.length === 1
                ? `Attached ${attached[0].filename}`
                : `Attached ${attached.length} files`);
        }
        const imageRejections = Array.isArray(rejectedImages) ? rejectedImages.filter(Boolean) : [];
        if (imageRejections.length > 0) {
            statusParts.push(`Skipped ${imageRejections.map((item) => `${item.name} (${item.reason})`).join(", ")}`);
        }
        this.setSessionStatus(resolvedSessionId, statusParts.join("; "));
        return attached;
    }

    async confirmArtifactUploadModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "artifactUpload") return;
        const filePath = String(modal.value || "").trim();
        if (!filePath) {
            this.dispatch({ type: "ui/status", text: "File path cannot be empty" });
            return;
        }
        if (typeof this.transport.uploadArtifactFromPath !== "function") {
            this.dispatch({ type: "ui/status", text: "Artifact upload is not supported by this transport" });
            return;
        }

        this.dispatch({
            type: "ui/status",
            text: "Uploading artifact...",
        });

        try {
            const sessionId = modal.sessionId || await this.ensurePromptAttachmentSessionId();
            const upload = await this.transport.uploadArtifactFromPath(sessionId, filePath);
            const result = await this.finalizeArtifactUpload(upload, { sessionId, suppressStatus: true });
            this.dispatch({ type: "ui/modal", modal: null });
            // host attach-by-path: an uploaded raster image is also staged as a
            // prompt attachment so the next message shows it to the model —
            // same send path as the portal's paste/drop chips.
            if (this.stageUploadedImageAttachment(result, sessionId)) {
                this.dispatch({
                    type: "ui/status",
                    text: `Uploaded ${result.filename} — attached to your next message`,
                });
                return;
            }
            this.dispatch({
                type: "ui/status",
                text: `Uploaded ${result.filename}`,
            });
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Upload failed: ${error?.message || String(error)}`,
            });
        }
    }

    openRenameSessionModal() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }

        const session = state.sessions.byId[sessionId];
        if (!session) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        if (session.isSystem) {
            this.dispatch({ type: "ui/status", text: "System session titles are fixed" });
            return;
        }

        const agentTitles = this.cachedAgentTitles(session.agentId);
        const value = getRenameSessionEditableTitle(session, agentTitles || []);
        const agentTitlePrefix = getRenameSessionPrefix(session, agentTitles || []);
        const maxLength = getRenameSessionMaxLength(session);
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "renameSession",
                // A group row's id is synthetic, so showing its short form
                // reads as a stray hex string rather than an identifier.
                title: session.isGroup ? "Rename folder" : `Rename (${shortSessionIdValue(sessionId)})`,
                sessionId,
                previousFocus: state.ui.focusRegion,
                value,
                cursorIndex: value.length,
                agentTitlePrefix,
                currentTitle: String(session.title || "").trim(),
                maxLength,
                // Folders share this modal but not its caveats: a group has no
                // agent and no LLM-generated title, so the selector suppresses
                // the auto-title warning for them.
                isGroup: Boolean(session.isGroup),
            },
        });
        this.dispatch({
            type: "ui/status",
            text: session.isGroup
                ? "Type a new folder name and press Enter to save"
                : agentTitlePrefix
                    ? `Rename title for ${agentTitlePrefix}; the agent-name prefix stays fixed`
                    : "Type a new session title and press Enter to save",
        });
        // The agent's display title decides whether a prefix such as
        // "Agent Smith" is the agent's name. Load it once; if it changes the
        // answer while the person has not typed yet, correct the open box.
        if (session.agentId && !agentTitles) {
            void this.loadAgentTitles().then(() => {
                const titles = this.cachedAgentTitles(session.agentId) || [];
                const open = this.getState().ui.modal;
                if (!open || open.type !== "renameSession" || open.sessionId !== sessionId || open.value !== value) return;
                const nextPrefix = getRenameSessionPrefix(session, titles);
                if (nextPrefix === agentTitlePrefix) return;
                const nextValue = getRenameSessionEditableTitle(session, titles);
                this.updateRenameSessionModal({ agentTitlePrefix: nextPrefix, value: nextValue, cursorIndex: nextValue.length });
            }).catch(() => {});
        }
    }

    /** Catalog display titles for an agent, or null until the catalog has loaded. */
    cachedAgentTitles(agentId) {
        const byAgent = this.getState().agentTitles;
        if (!byAgent) return null;
        return byAgent[comparableAgentTitle(agentId)] || [];
    }

    rememberAgentTitles(agents) {
        if (!Array.isArray(agents)) return;
        const byAgent = {};
        for (const agent of agents) {
            if (!agent?.name || !agent?.title) continue;
            const key = comparableAgentTitle(agent.name);
            (byAgent[key] ||= []).push(String(agent.title));
        }
        const current = this.getState().agentTitles;
        if (current && JSON.stringify(current) === JSON.stringify(byAgent)) return;
        this.dispatch({ type: "agents/titles", agentTitles: byAgent });
    }

    async loadAgentTitles() {
        if (this.getState().agentTitles || typeof this.transport.listCreatableAgents !== "function") return;
        this._agentTitlesLoad ||= this.transport.listCreatableAgents()
            .then((agents) => this.rememberAgentTitles(agents))
            .finally(() => { this._agentTitlesLoad = null; });
        await this._agentTitlesLoad;
    }

    /**
     * Open the Terminate/Restart picker for the active session. The picker is
     * a tiny three-button modal: Mark Completed / Cancel / Delete for ordinary
     * sessions, or Complete & Restart / Terminate & Restart / Hard Delete &
     * Restart for system sessions. Each choice closes the picker and dispatches
     * the corresponding action command, which itself opens the existing
     * per-action confirm modal. Provides a mobile-friendly entry point to
     * terminal actions that are otherwise only reachable via keyboard shortcuts.
     */
    async openTerminatePickerModal() {
        const state = this.getState();
        const selectedIds = Array.isArray(state.sessions.selectedIds) ? state.sessions.selectedIds : [];
        if (state.sessions.selectMode && selectedIds.length >= 1) {
            const eligible = this.getBulkSelectedSessionActions(state).eligible;
            if (eligible.length === 0) {
                this.dispatch({ type: "ui/status", text: "No selected sessions can be terminated" });
                return;
            }
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "terminatePicker",
                    title: "Terminate Selected Sessions",
                    previousFocus: state.ui.focusRegion,
                    bulkCount: eligible.length,
                    skippedCount: selectedIds.length - eligible.length,
                    selectedIds: eligible.map((session) => session.sessionId),
                },
            });
            this.dispatch({ type: "ui/status", text: "Choose what to do with the selected sessions" });
            return;
        }
        // Workflow Simplified (S9): a selected Workflow row is stopped, canceled or deleted as a Workflow.
        const highlighted = this.highlightedWorkflowRow(state);
        if (highlighted) {
            const row = state.sessions.byId[highlighted];
            const workflowState = workflowStateOf(row, state.ui.workflowViews?.[highlighted] ?? null);
            this.ensureWorkflowReadModel(highlighted).catch(() => {});
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "terminatePicker",
                    title: workflowRowTitle(state.sessions.byId, row, state.ui.workflowViews),
                    sessionId: highlighted,
                    previousFocus: state.ui.focusRegion,
                    workflow: { ended: ["completed", "failed", "canceled"].includes(workflowState?.key) },
                },
            });
            return;
        }
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        const session = state.sessions.byId[sessionId];
        if (!session) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        if (session.isSystem) {
            const label = String(session.title || session.agentId || sessionId.slice(0, 8)).trim();
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "terminatePicker",
                    title: "Restart System Session",
                    sessionId,
                    previousFocus: state.ui.focusRegion,
                    sessionTitle: label,
                    state: String(session.state || "").trim(),
                    systemRestart: true,
                },
            });
            this.dispatch({ type: "ui/status", text: "Choose how to restart the system session" });
            return;
        }
        if (session.isGroup) {
            this.dispatch({ type: "ui/status", text: "Groups are containers; manage sessions individually." });
            return;
        }
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "terminatePicker",
                title: `Terminate (${shortSessionIdValue(sessionId)})`,
                sessionId,
                previousFocus: state.ui.focusRegion,
                sessionTitle: String(session.title || "").trim(),
                state: String(session.state || "").trim(),
                // Regenerate is NOT a terminal disposition — it lives in
                // Manage session (General) where the rest of the "change this
                // session" actions are. This picker is purely terminal.
                canRegenerate: false,
            },
        });
    }

    /**
     * Workflow Simplified, review UI-1: the Workflow row the session list's actions target. A Workflow row selected under
     * its session keeps the session active (the session stays in the middle) and is highlighted; the Terminate button, and the
     * shortcuts c, d and D in the portal, then act on that Workflow, never on its session. Null when no
     * Workflow row is highlighted, or in select mode (its selection is the target).
     */
    highlightedWorkflowRow(state = this.getState()) {
        if (state.sessions.selectMode && Array.isArray(state.sessions.selectedIds) && state.sessions.selectedIds.length >= 1) return null;
        const id = workflowHighlightedSessionId(state.sessions);
        return id && id !== state.sessions.activeSessionId && state.sessions.byId[id]?.sessionKind === "workflow" ? id : null;
    }

    /**
     * UI-1: a lifecycle shortcut (c cancel, d done, D delete) while a Workflow row is highlighted. Cancel and done open
     * that Workflow's Terminate choices (Stop, Cancel, Delete: what its row offers), delete asks to delete that Workflow;
     * each names the Workflow and binds its id. Returns whether the shortcut was taken for a Workflow.
     */
    async workflowRowShortcut(action, { confirmed = false } = {}) {
        if (confirmed) return false;
        const state = this.getState();
        const workflowId = this.highlightedWorkflowRow(state);
        if (!workflowId) return false;
        if (action === "delete") {
            await this.terminateWorkflowRow(workflowId, "delete", workflowRowTitle(state.sessions.byId, state.sessions.byId[workflowId], state.ui.workflowViews));
        } else {
            await this.openTerminatePickerModal();
        }
        return true;
    }

    async pickTerminateAction(action) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "terminatePicker") return;
        const previousFocus = modal.previousFocus;
        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) this.setFocus(previousFocus);
        if (modal.workflow && modal.sessionId) {
            await this.terminateWorkflowRow(modal.sessionId, action, modal.title);
            return;
        }
        if (action === "complete") {
            await this.completeActiveSession();
        } else if (action === "cancel") {
            await this.cancelActiveSession();
        } else if (action === "delete") {
            await this.deleteActiveSession();
        } else if (action === "regenerate") {
            await this.regenerateActiveSession();
        }
    }

    /**
     * Workflow Simplified (S9, O7): a Workflow row's Terminate menu. "stop" lets started nodes finish (a graceful stop),
     * "cancel" interrupts them now, each sent for the Workflow's live run as its Stop dialog sends it; "delete" asks
     * once, then deletes the Workflow (the server ends a run that has not ended). The server decides each one.
     */
    async terminateWorkflowRow(sessionId, action, title = null) {
        const state = this.getState();
        const name = title || "this Workflow";
        if (action === "delete") {
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Delete Workflow",
                    message: `Delete ${name}? Its graph, its log and its agent sessions are removed. This cannot be undone.`,
                    confirmLabel: "Delete",
                    action: "deleteWorkflow",
                    sessionId,
                    previousFocus: state.ui.focusRegion,
                },
            });
            return;
        }
        if (action !== "stop" && action !== "cancel") return;
        const model = state.ui.workflowViews?.[sessionId]?.readModel ?? null;
        const live = model?.run && model.run.mode !== "test" ? model.run.runId
            : Array.isArray(model?.runs) ? model.runs.find((run) => run?.mode === "live")?.runId : null;
        if (typeof live !== "string" || !live) {
            this.dispatch({ type: "ui/status", text: `${name} is not read yet. Try again in a moment.` });
            this.ensureWorkflowReadModel(sessionId, { force: true }).catch(() => {});
            return;
        }
        await this.sendWorkflowRunCommand(sessionId, { operation: action, runId: live, confirmed: true });
    }

    /** Delete one Workflow (S9), confirmed: its session goes, and with it its run (the server ends it when it has not ended). */
    async deleteWorkflowSession(sessionId) {
        if (!sessionId || typeof this.transport?.deleteSession !== "function") return;
        try {
            await this.transport.deleteSession(sessionId);
            this.handleSessionGone(sessionId);
            this.dispatch({ type: "ui/status", text: "The Workflow was deleted." });
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `The Workflow was not deleted: ${error?.message || String(error)}` });
        }
        await this.refreshSessions().catch(() => {});
    }

    getBulkSelectedSessionActions(state = this.getState()) {
        const selectedIds = Array.isArray(state.sessions.selectedIds) ? state.sessions.selectedIds : [];
        const uniqueIds = [...new Set(selectedIds.map((id) => String(id || "").trim()).filter(Boolean))];
        const selected = uniqueIds
            .map((id) => state.sessions.byId[id])
            .filter(Boolean);
        const eligible = selected.filter((session) => !session.isSystem && !session.isGroup);
        return {
            selected,
            eligible,
            skippedCount: selected.length - eligible.length,
        };
    }

    updateRenameSessionModal(updater) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return null;
        const nextModal = typeof updater === "function" ? updater(modal) : updater;
        if (!nextModal) return null;
        this.dispatch({
            type: "ui/modal",
            modal: {
                ...modal,
                ...nextModal,
            },
        });
        return this.getState().ui.modal;
    }

    setRenameSessionValue(value, cursorIndex = String(value || "").length) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        const safeValue = clampRenameSessionValue(value, modal.maxLength);
        const safeCursor = clampPromptCursor(safeValue, cursorIndex);
        this.updateRenameSessionModal({
            value: safeValue,
            cursorIndex: safeCursor,
        });
    }

    insertRenameSessionText(text) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        const next = insertPromptTextAtCursor(modal.value || "", modal.cursorIndex || 0, clampRenameSessionValue(text, modal.maxLength));
        this.setRenameSessionValue(next.prompt, next.cursor);
    }

    deleteRenameSessionChar() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        const next = deletePromptCharBackward(modal.value || "", modal.cursorIndex || 0);
        this.setRenameSessionValue(next.prompt, next.cursor);
    }

    moveRenameSessionCursor(delta) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        this.setRenameSessionValue(modal.value || "", clampPromptCursor(modal.value || "", (modal.cursorIndex || 0) + delta));
    }

    moveRenameSessionCursorToBoundary(kind) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        this.setRenameSessionValue(modal.value || "", kind === "start" ? 0 : String(modal.value || "").length);
    }

    async confirmRenameSessionModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "renameSession") return;
        const sessionId = modal.sessionId;
        if (!sessionId) return;

        const requestedTitle = String(modal.value || "").trim();
        if (!requestedTitle) {
            this.dispatch({ type: "ui/status", text: "Title cannot be empty" });
            return;
        }

        // Group rows live under the same Rename action but are renamed via
        // the session-group API rather than renameSession (which only
        // accepts real session ids).
        const session = this.getState().sessions.byId[sessionId];
        const groupId = session?.isGroup
            ? (session.groupId || sessionGroupIdFromRowId(sessionId))
            : null;
        if (groupId) {
            if (typeof this.transport.updateSessionGroup !== "function") {
                this.dispatch({ type: "ui/status", text: "Group renaming is not supported by this transport" });
                return;
            }
            const previousFocus = modal.previousFocus;
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) this.setFocus(previousFocus);
            this.dispatch({ type: "ui/status", text: `Renaming group ${groupId.slice(0, 8)}...` });
            try {
                await this.transport.updateSessionGroup(groupId, { title: requestedTitle });
                await this.refreshSessions();
                this.dispatch({ type: "ui/status", text: `Renamed group ${requestedTitle}` });
            } catch (error) {
                this.dispatch({
                    type: "ui/status",
                    text: `Rename failed: ${error?.message || String(error)}`,
                });
            }
            return;
        }

        if (typeof this.transport.renameSession !== "function") {
            this.dispatch({ type: "ui/status", text: "Session renaming is not supported by this transport" });
            return;
        }

        const previousFocus = modal.previousFocus;
        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) {
            this.setFocus(previousFocus);
        }

        this.dispatch({
            type: "ui/status",
            text: `Renaming ${shortSessionIdValue(sessionId)}...`,
        });

        try {
            await this.transport.renameSession(sessionId, requestedTitle);
            await this.refreshSessions();
            this.scheduleSessionDetailSync(sessionId, 100);
            this.dispatch({
                type: "ui/status",
                text: `Renamed ${shortSessionIdValue(sessionId)}`,
            });
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Rename failed: ${error?.message || String(error)}`,
            });
        }
    }

    /**
     * Cycle the active session's general visibility:
     * private → shared_read → shared_write → private. Visibility is a
     * per-session property, so system sessions and group rows are refused.
     */
    async cycleSessionVisibility() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        const session = sessionId ? state.sessions.byId[sessionId] : null;
        if (!session) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        if (session.isGroup) {
            this.dispatch({ type: "ui/status", text: "Groups don't have visibility" });
            return;
        }
        // The server's decision on the session view; a disabled or unknown one sends nothing.
        const sharingState = sessionSharingState(session);
        if (sharingState.state !== "allowed") {
            this.dispatch({ type: "ui/status", text: sharingState.reason });
            return;
        }
        if (typeof this.transport.getSessionAccess !== "function") {
            this.dispatch({ type: "ui/status", text: "Cannot verify sharing policy for this session" });
            return;
        }
        let access = null;
        try {
            access = await this.transport.getSessionAccess(sessionId);
        } catch (error) {
            this.dispatch({ type: "ui/status", text: error?.message || String(error) });
            return;
        }
        if (this.getState().sessions.activeSessionId !== sessionId) return;
        if (!access) {
            this.dispatch({ type: "ui/status", text: "Session access could not be resolved" });
            return;
        }
        if (access.isSystem) {
            this.dispatch({ type: "ui/status", text: "System session visibility is controlled by deployment policy" });
            return;
        }
        if (typeof this.transport.setSessionVisibility !== "function") {
            this.dispatch({ type: "ui/status", text: "Not supported by this transport" });
            return;
        }
        const next = cycleValue(
            sharingState.writeReason ? ["private", "shared_read"] : ["private", "shared_read", "shared_write"],
            session.visibility || "private",
            1,
        );
        try {
            await this.transport.setSessionVisibility(sessionId, next);
            await this.refreshSessions();
            this.dispatch({ type: "ui/status", text: `Visibility → ${next}` });
        } catch (error) {
            if (await this.applySharingRefusal(sessionId, error)) return;
            this.dispatch({ type: "ui/status", text: error?.message || String(error) });
        }
    }

    /**
     * A share refused by the session identity's policy after a stale allowed read: the cached decision becomes the
     * refusal's (unknown when it carries none well formed), the status shows its reason, and the session is read again
     * once. The refused change is never retried. False for any other error.
     */
    async applySharingRefusal(sessionId, error) {
        if (!sessionId || error?.code !== SHARING_DISABLED_BY_IDENTITY_POLICY) return false;
        const decision = sharingDisabledDecision(error.sharing);
        this.dispatch({ type: "sessions/merged", session: { sessionId, sharing: decision } });
        this.dispatch({ type: "ui/status", text: sessionSharingState({ sharing: decision }).reason });
        await this.syncSessionDetail(sessionId).catch(() => {});
        return true;
    }

    /**
     * Open the Share modal for the active session: shows the general
     * visibility plus the per-person grant list, with a single input line
     * for edits — `name [r|w]` grants, `-name` revokes. The current grants
     * are loaded up front so the modal (and revoke matching) can render
     * them without another round trip.
     */
    async openShareSessionModal() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        const session = sessionId ? state.sessions.byId[sessionId] : null;
        if (!session) {
            this.dispatch({ type: "ui/status", text: "No session selected" });
            return;
        }
        if (session.isGroup) {
            this.dispatch({ type: "ui/status", text: "Groups can't be shared" });
            return;
        }
        const sharingState = sessionSharingState(session);
        if (sharingState.state !== "allowed") {
            this.dispatch({ type: "ui/status", text: sharingState.reason });
            return;
        }
        if (typeof this.transport.getSessionAccess !== "function" || typeof this.transport.listSessionShares !== "function") {
            this.dispatch({ type: "ui/status", text: "Session sharing policy is not available on this transport" });
            return;
        }
        const request = (this._shareModalOpenRequest = (this._shareModalOpenRequest || 0) + 1);
        let access, shares;
        try {
            [access, shares] = await Promise.all([
                this.transport.getSessionAccess(sessionId),
                this.transport.listSessionShares(sessionId),
            ]);
        } catch (error) {
            this.dispatch({ type: "ui/status", text: error?.message || String(error) });
            return;
        }
        const latest = this.getState();
        if (request !== this._shareModalOpenRequest || latest.sessions.activeSessionId !== sessionId) return;
        if (!access) {
            this.dispatch({ type: "ui/status", text: "Session access could not be resolved" });
            return;
        }
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "shareSession",
                title: `Share (${shortSessionIdValue(sessionId)})`,
                sessionId,
                previousFocus: state.ui.focusRegion,
                value: "",
                cursorIndex: 0,
                shares: Array.isArray(shares) ? shares : [],
                visibility: access.visibility || "private",
                isSystem: Boolean(access.isSystem),
                systemVisibility: access.systemVisibility ?? null,
                openRequest: request,
            },
        });
        this.dispatch({ type: "ui/status", text: access.isSystem
            ? "System policy: -name revokes an existing grant; new grants are disabled"
            : "name [r|w] grants · -name revokes · Enter apply" });
    }

    updateShareSessionModal(updater) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return null;
        const nextModal = typeof updater === "function" ? updater(modal) : updater;
        if (!nextModal) return null;
        this.dispatch({ type: "ui/modal", modal: { ...modal, ...nextModal } });
        return this.getState().ui.modal;
    }

    setShareSessionValue(value, cursorIndex = String(value || "").length) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        const safeValue = clampRenameSessionValue(value, 120);
        const safeCursor = clampPromptCursor(safeValue, cursorIndex);
        this.updateShareSessionModal({ value: safeValue, cursorIndex: safeCursor });
    }

    insertShareSessionText(text) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        const next = insertPromptTextAtCursor(modal.value || "", modal.cursorIndex || 0, clampRenameSessionValue(text, 120));
        this.setShareSessionValue(next.prompt, next.cursor);
    }

    deleteShareSessionChar() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        const next = deletePromptCharBackward(modal.value || "", modal.cursorIndex || 0);
        this.setShareSessionValue(next.prompt, next.cursor);
    }

    moveShareSessionCursor(delta) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        this.setShareSessionValue(modal.value || "", clampPromptCursor(modal.value || "", (modal.cursorIndex || 0) + delta));
    }

    moveShareSessionCursorToBoundary(kind) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        this.setShareSessionValue(modal.value || "", kind === "start" ? 0 : String(modal.value || "").length);
    }

    /**
     * Apply the typed share command. Empty input just closes the modal.
     * `-name` (or `revoke name`) revokes an existing grant; anything else
     * grants, with an optional trailing r/read/w/write access token
     * (default read). The grantee is resolved against the member directory
     * when the transport exposes it; unmatched text falls back to a raw
     * subject so a grant can target someone who has never signed in —
     * an email-keyed grant binds at their first sign-in.
     */
    async confirmShareSessionModal() {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "shareSession") return;
        const sessionId = modal.sessionId;
        if (!sessionId) return;

        const raw = String(modal.value || "").trim();
        const previousFocus = modal.previousFocus;
        if (!raw) {
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) this.setFocus(previousFocus);
            return;
        }

        // Revoke: `-name` or `revoke name` targets an existing grant by
        // subject, email, or display name (case-insensitive).
        const revokeWho = raw.startsWith("-")
            ? raw.slice(1).trim()
            : (raw.toLowerCase().startsWith("revoke ") ? raw.slice("revoke ".length).trim() : null);
        if (revokeWho !== null) {
            const needle = revokeWho.toLowerCase();
            const grant = (modal.shares || []).find((row) =>
                (row.subject && String(row.subject).toLowerCase() === needle)
                || (row.email && String(row.email).toLowerCase() === needle)
                || (row.displayName && String(row.displayName).toLowerCase() === needle));
            if (!grant) {
                this.dispatch({ type: "ui/status", text: `No grant matching "${revokeWho}"` });
                return;
            }
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) this.setFocus(previousFocus);
            try {
                await this.transport.revokeSessionShare(sessionId, { provider: grant.provider, subject: grant.subject });
                this.dispatch({ type: "ui/status", text: `Revoked ${revokeWho}` });
            } catch (error) {
                this.dispatch({ type: "ui/status", text: error?.message || String(error) });
            }
            return;
        }

        if (typeof this.transport.getSessionAccess !== "function") {
            this.dispatch({ type: "ui/status", text: "Cannot verify sharing policy for this session" });
            return;
        }
        let policy = null;
        try {
            policy = await this.transport.getSessionAccess(sessionId);
        } catch (error) {
            this.dispatch({ type: "ui/status", text: error?.message || String(error) });
            return;
        }
        const currentModal = this.getState().ui.modal;
        if (!currentModal || currentModal.type !== "shareSession" || currentModal.sessionId !== sessionId
            || currentModal.openRequest !== modal.openRequest || currentModal.value !== modal.value) return;
        if (this.getState().sessions.activeSessionId !== sessionId) return;
        if (!policy || policy.isSystem) {
            this.dispatch({ type: "ui/status", text: policy?.isSystem
                ? "System session grants are controlled by deployment policy; only revocation is allowed"
                : "Session access could not be resolved" });
            return;
        }

        // Grant: an optional trailing access token picks read/write.
        const tokens = raw.split(/\s+/);
        const accessByToken = { r: "read", read: "read", w: "write", write: "write" };
        const lastToken = tokens.length > 1 ? tokens[tokens.length - 1].toLowerCase() : null;
        const access = lastToken && accessByToken[lastToken] ? accessByToken[lastToken] : "read";
        const who = lastToken && accessByToken[lastToken] ? tokens.slice(0, -1).join(" ") : raw;

        // Resolve the typed text against the member directory: an exact
        // displayName/email/subject match wins; otherwise a unique partial
        // match is accepted and multiple partial matches are ambiguous.
        const needle = who.toLowerCase();
        let grantee = null;
        if (typeof this.transport.listKnownUsers === "function") {
            let users = [];
            try {
                users = await this.transport.listKnownUsers({ limit: 500 });
            } catch {
                users = [];
            }
            const candidates = Array.isArray(users) ? users : [];
            grantee = candidates.find((user) =>
                (user.displayName && user.displayName.toLowerCase() === needle)
                || (user.email && user.email.toLowerCase() === needle)
                || (user.subject && user.subject.toLowerCase() === needle)) || null;
            if (!grantee) {
                const partial = candidates.filter((user) =>
                    (user.displayName && user.displayName.toLowerCase().includes(needle))
                    || (user.email && user.email.toLowerCase().includes(needle))
                    || (user.subject && user.subject.toLowerCase().includes(needle)));
                if (partial.length === 1) {
                    grantee = partial[0];
                } else if (partial.length > 1) {
                    this.dispatch({ type: "ui/status", text: `"${who}" is ambiguous (${partial.length} matches)` });
                    return;
                }
            }
        }
        if (!grantee) {
            // Not-yet-seen user: treat the text as a raw subject under the
            // caller's provider (mirrors the portal's resolveGrantee).
            const principal = this.getState().auth?.principal || null;
            grantee = { provider: principal?.provider || "dev", subject: who, email: null, displayName: null };
        }

        this.dispatch({ type: "ui/modal", modal: null });
        if (previousFocus) this.setFocus(previousFocus);
        try {
            await this.transport.grantSessionShare(
                sessionId,
                { provider: grantee.provider, subject: grantee.subject, email: grantee.email ?? null, displayName: grantee.displayName ?? null },
                access,
            );
            this.dispatch({ type: "ui/status", text: `Granted ${access} to ${who}` });
        } catch (error) {
            if (await this.applySharingRefusal(sessionId, error)) return;
            this.dispatch({ type: "ui/status", text: error?.message || String(error) });
        }
    }

    closeModal() {
        const modal = this.getState().ui.modal;
        if (!modal) return;
        this._closedDialogs = (this._closedDialogs || 0) + 1;
        this.dispatch({ type: "ui/modal", modal: null });
        if (modal.type === "themePicker" && modal.currentThemeId) {
            this.dispatch({ type: "ui/theme", themeId: modal.currentThemeId });
        }
        if (modal.previousFocus) {
            this.setFocus(modal.previousFocus);
        }
        if (modal.type === "confirm" && modal.action === "identityTokenApproval" && modal.identityTokenRequest) {
            // Closing the prompt (✕, Escape, n) is not an answer: the request stays open and waits under Review.
            // Only the Deny button denies.
            this._parkIdentityTokenRequest(modal.identityTokenRequest);
            this._showNextIdentityTokenRequest();
            return;
        }
        const text = modal.type === "confirm" && modal.action === "clearSessionWorkspace"
            ? "Workspace not cleared (cancelled)"
            : "Connected";
        this.dispatch({ type: "ui/status", text });
        this._showNextIdentityTokenRequest();
    }

    /**
     * Open or close one agent-picker section.
     *
     * The visible row list is rebuilt from the catalog, and selection is
     * carried by ITEM ID rather than index: collapsing a section above the
     * cursor shifts every index below it, and re-using the old number would
     * silently move the highlight onto a different agent.
     */
    /**
     * This person's per-agent start counts, from their profile settings.
     * Best-effort by design: a profile that cannot be read sorts the picker
     * alphabetically instead of refusing to open.
     */
    async _loadAgentPickerUsage() {
        try {
            if (typeof this.transport.getCurrentUserProfile !== "function") return null;
            const profile = await this.transport.getCurrentUserProfile();
            const raw = profile?.profileSettings?.[AGENT_USAGE_SETTING];
            if (!raw || typeof raw !== "object") return {};
            const usage = {};
            for (const [name, count] of Object.entries(raw)) {
                const n = Number(count);
                if (Number.isFinite(n) && n > 0) usage[name] = n;
            }
            return usage;
        } catch {
            return null;
        }
    }

    /**
     * Count one start. Read-modify-write against the whole settings document,
     * because that is the shape the API takes — so a concurrent write from
     * another tab can lose a count. A miscount only reorders a picker, which
     * is not worth a locking protocol.
     */
    async _recordAgentPickerUse(agentName) {
        const name = String(agentName || "").trim();
        if (!name) return;
        try {
            if (typeof this.transport.getCurrentUserProfile !== "function"
                || typeof this.transport.setCurrentUserProfileSettings !== "function") return;
            const profile = await this.transport.getCurrentUserProfile();
            const settings = { ...(profile?.profileSettings || {}) };
            const usage = { ...(settings[AGENT_USAGE_SETTING] || {}) };
            usage[name] = (Number(usage[name]) || 0) + 1;
            settings[AGENT_USAGE_SETTING] = usage;
            // Into state before the network: the portal's own profile save
            // fires on the very activeSessionId change this create causes,
            // and it writes the whole document from state. If state does not
            // have the new count by then, that save erases it.
            this.dispatch({ type: "ui/agentPickerUsage", usage });
            await this.transport.setCurrentUserProfileSettings({ settings });
        } catch {
            // Never let bookkeeping fail a session create.
        }
    }

    /** Re-run the list against a new query or sort, keeping the selection. */
    _refreshAgentPicker(patch) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "sessionAgentPicker") return;
        const next = { ...modal, ...patch };
        const items = buildAgentPickerItems(next.catalog || [], {
            query: next.query,
            sort: next.sort,
            usage: next.usage,
            genericItem: next.genericItem || null,
            workflowItems: next.workflowItems || [],
        });
        // Keep the same agent selected when it survives the new list; land on
        // the first row when it does not, so Enter always does something.
        const selectedId = modal.items?.[modal.selectedIndex || 0]?.id;
        const keptIndex = items.findIndex((item) => item.id === selectedId);
        this.dispatch({
            type: "ui/modal",
            modal: { ...next, items, selectedIndex: keptIndex >= 0 ? keptIndex : 0 },
        });
    }

    setAgentPickerQuery(query) {
        this._refreshAgentPicker({ query: String(query ?? "") });
    }

    setAgentPickerSort(sort) {
        if (!AGENT_PICKER_SORTS.includes(sort)) return;
        this._agentPickerSort = sort;      // remembered for the next open
        this._refreshAgentPicker({ sort });
    }

    /**
     * Left/right on the agent picker: nothing.
     *
     * These keys used to open and close package headings. The picker is a flat
     * list of agents now, so there is nothing to expand — and returning false
     * matters, because that is what lets the keystroke reach the search box and
     * move the caret instead of being swallowed here.
     */
    moveAgentPickerSection() {
        return false;
    }

    moveModalSelection(delta) {
        const modal = this.getState().ui.modal;
        if (!modal) return;
        if (modal.type === "help") {
            const current = Math.max(0, Number(modal.selectedIndex) || 0);
            this.dispatch({ type: "ui/modalSelection", index: Math.max(0, current + delta) });
            return;
        }
        if (modal.type === "sessionAgentPicker" && modal.sandbox && modal.tab === "sandbox") {
            const { choices = [], selectedId } = dialogSandbox(modal);
            const current = choices.findIndex((choice) => choice.id === selectedId);
            const next = current < 0 ? (delta > 0 ? 0 : choices.length - 1) : (current + delta + choices.length) % choices.length;
            void this.selectSandboxTabChoice(choices[next]?.id);
            return;
        }
        if (!Array.isArray(modal.items) || modal.items.length === 0) return;
        if (modal.type === "logFilter" || modal.type === "filesFilter" || modal.type === "historyFormat") {
            const currentPaneIndex = Math.max(0, Math.min(Number(modal.selectedIndex) || 0, modal.items.length - 1));
            const selected = modal.items[currentPaneIndex];
            if (!selected || !Array.isArray(selected.options) || selected.options.length === 0) return;
            const optionIds = selected.options.map((option) => option.id).filter(Boolean);
            if (optionIds.length === 0) return;
            const currentValue = modal.type === "filesFilter"
                ? this.getState().files.filter?.[selected.id] || optionIds[0]
                : modal.type === "historyFormat"
                    ? this.getState().executionHistory?.format || optionIds[0]
                    : this.getState().logs.filter?.[selected.id] || optionIds[0];
            const nextValue = cycleValue(optionIds, currentValue, delta);
            const nextOption = selected.options.find((option) => option.id === nextValue) || selected.options[0];
            this.dispatch({
                type: modal.type === "filesFilter" ? "files/filter" : modal.type === "historyFormat" ? "executionHistory/format" : "logs/filter",
                filter: modal.type === "historyFormat" ? undefined : { [selected.id]: nextValue },
                ...(modal.type === "historyFormat" ? { format: nextValue } : {}),
            });
            if (modal.type === "filesFilter") {
                this.ensureFilesForScope(nextValue).catch(() => {});
                this.ensureSelectedFilePreview().catch(() => {});
            }
            this.dispatch({
                type: "ui/status",
                text: `${modal.type === "filesFilter" ? "Files" : modal.type === "historyFormat" ? "History" : "Log"} filter updated: ${selected.label} = ${nextOption?.label || nextValue}`,
            });
            return;
        }
        const current = Math.max(0, Number(modal.selectedIndex) || 0);
        const next = Math.max(0, Math.min(current + delta, modal.items.length - 1));
        this.dispatch({ type: "ui/modalSelection", index: next });
    }

    moveModalPane(delta) {
        const modal = this.getState().ui.modal;
        if (modal?.type === "sessionAgentPicker") {
            this.moveAgentPickerSection(delta);
            return;
        }
        if (!modal || (modal.type !== "logFilter" && modal.type !== "filesFilter" && modal.type !== "historyFormat") || !Array.isArray(modal.items) || modal.items.length === 0) return;
        const current = Math.max(0, Number(modal.selectedIndex) || 0);
        const next = (current + delta + modal.items.length) % modal.items.length;
        const selected = modal.items[next];
        const currentValue = modal.type === "filesFilter"
            ? this.getState().files.filter?.[selected.id] || selected.options?.[0]?.id
            : modal.type === "historyFormat"
                ? this.getState().executionHistory?.format || selected.options?.[0]?.id
                : this.getState().logs.filter?.[selected.id] || selected.options?.[0]?.id;
        const currentOption = selected.options?.find((option) => option.id === currentValue) || selected.options?.[0];
        this.dispatch({ type: "ui/modalSelection", index: next });
        this.dispatch({
            type: "ui/status",
            text: `Editing ${selected.label}: ${currentOption?.label || currentValue || ""}`,
        });
    }

    async confirmModal() {
        const modal = this.getState().ui.modal;
        if (!modal) return;
        if (modal.type === "help") {
            this.closeModal();
            return;
        }
        if (modal.type === "confirm") {
            const previousFocus = modal.previousFocus;
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) this.setFocus(previousFocus);
            if (modal.action === "cancelSession") {
                await this.cancelActiveSession({ confirmed: true });
            } else if (modal.action === "completeSession") {
                await this.completeActiveSession("Completed by user", { confirmed: true });
            } else if (modal.action === "deleteSession") {
                await this.deleteActiveSession({ confirmed: true });
            } else if (modal.action === "deleteWorkflow") {
                await this.deleteWorkflowSession(modal.sessionId);
            } else if (modal.action === "removeSystemSession") {
                await this.removeOrphanedSystemSession(modal.sessionId);
            } else if (modal.action === "regenerateSession") {
                await this.regenerateActiveSession({ confirmed: true, ...(modal.extras || {}) });
            } else if (modal.action === "clearSessionWorkspace") {
                await this.clearActiveSessionWorkspace({ confirmed: true });
            } else if (modal.action === "deleteArtifact") {
                await this.deleteSelectedArtifact({ confirmed: true });
            } else if (modal.action === "deleteMarkedArtifacts") {
                await this.deleteMarkedArtifacts({ confirmed: true });
            } else if (modal.action === "deleteAdminProvider") {
                await this.deleteSelectedAdminProvider();
            } else if (modal.action === "identityTokenApproval" && modal.identityTokenRequest) {
                const live = identityTokenRequestLive(modal.identityTokenRequest);
                this._dequeueIdentityTokenRequest(modal.identityTokenRequest.requestId, { expired: !live });
                if (live) await this._allowIdentityToken(modal.identityTokenRequest);
                this._showNextIdentityTokenRequest();
            } else if (modal.action === "alert") {
                this._showNextIdentityTokenRequest();
            } else if (modal.action === "workflowRunCommand") {
                const { sessionId, ...command } = modal.workflowRunCommand || {};
                const result = await this.sendWorkflowRunCommand(sessionId, { ...command, confirmed: true });
                if (!result.ok && (result.reason === "failed" || result.reason === "unconfirmed")) {
                    const notice = workflowRunCommandNotice(this.getState().ui.workflowViews?.[sessionId]?.runCommand);
                    if (notice) this.dispatch({ type: "ui/status", text: notice.text });
                }
            }
            return;
        }
        if (modal.type === "artifactUpload") {
            await this.confirmArtifactUploadModal();
            return;
        }
        if (modal.type === "renameSession") {
            await this.confirmRenameSessionModal();
            return;
        }
        if (modal.type === "shareSession") {
            await this.confirmShareSessionModal();
            return;
        }
        if (modal.type === "sessionGroupPicker") {
            await this.confirmSessionGroupPickerModal();
            return;
        }
        if (modal.type === "sessionGroupName") {
            await this.confirmSessionGroupNameModal();
            return;
        }
        if (modal.type === "sessionWorkspace") {
            await this.confirmSetWorkspaceModal();
            return;
        }
        if (modal.type === "sessionOwnerFilter") {
            this.toggleSessionOwnerFilter();
            return;
        }
        if (modal.type === "filesFilter") {
            const previousFocus = modal.previousFocus;
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) this.setFocus(previousFocus);
            return;
        }
        if (modal.type === "themePicker") {
            const item = modal.items?.[modal.selectedIndex || 0];
            const nextTheme = getTheme(item?.id);
            if (!nextTheme) {
                this.dispatch({ type: "ui/status", text: "Unable to apply that theme" });
                return;
            }
            const previousFocus = modal.previousFocus;
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) {
                this.setFocus(previousFocus);
            }
            this.dispatch({ type: "ui/status", text: `Applied theme: ${nextTheme.label}` });
            return;
        }
        if (modal.type === "modelPicker") {
            const item = modal.items?.[modal.selectedIndex || 0];
            if (item?.disabled) {
                // Keep the picker open — the selection is unusable, not wrong.
                this.dispatch({
                    type: "ui/status",
                    text: item.ghcpKeyMissing
                        ? "This model needs a GitHub Copilot provider — add your own in Admin Console first"
                        : "This model is not available",
                });
                return;
            }
            // Each successor opener replaces this modal itself, so the overlay
            // is NOT dismissed here: doing that before an awaited step blinked
            // the dialog off screen for the length of the step's fetch.
            const previousFocus = modal.previousFocus;
            if (!item) {
                if (modal.sessionOptions?.mode === "switchModel") {
                    this.dispatch({ type: "ui/modal", modal: null });
                    if (previousFocus) {
                        this.setFocus(previousFocus);
                    }
                    this.dispatch({ type: "ui/status", text: "No model selected" });
                    return;
                }
                await this.openSessionAgentPicker({}, previousFocus);
                return;
            }
            const defaultReasoning = resolveDefaultReasoningEffort(item);
            if (modal.sessionOptions?.mode === "switchModel") {
                await this.openReasoningEffortPicker(item, {
                    ...(modal.sessionOptions || {}),
                    model: item.id,
                    reasoningEffort: defaultReasoning ?? null,
                }, previousFocus);
                return;
            }
            await this.openReasoningEffortPicker(item, {
                ...(modal.sessionOptions || {}),
                model: item.id,
                ...(defaultReasoning ? { reasoningEffort: defaultReasoning } : {}),
            }, previousFocus);
            return;
        }
        if (modal.type === "reasoningEffortPicker") {
            const item = modal.items?.[modal.selectedIndex || 0];
            const previousFocus = modal.previousFocus;
            const sessionOptions = modal.sessionOptions || {};
            // Not dismissed here — the tier step (or the agent step it falls
            // through to) replaces this modal in one dispatch.
            await this.openContextTierPicker(modal.modelItem, {
                ...sessionOptions,
                ...(item?.id ? { reasoningEffort: item.id } : {}),
            }, previousFocus);
            return;
        }
        if (modal.type === "contextTierPicker") {
            const item = modal.items?.[modal.selectedIndex || 0];
            const previousFocus = modal.previousFocus;
            const sessionOptions = modal.sessionOptions || {};
            const nextOptions = {
                ...sessionOptions,
                ...(item?.id ? { contextTier: item.id } : {}),
            };
            // Switch-model flow ends here — apply the model/effort/tier switch,
            // so this one DOES close the overlay. The new-session flow continues
            // to the agent picker, which replaces the modal itself once its
            // agent list has loaded.
            if (sessionOptions?.mode === "switchModel") {
                this.dispatch({ type: "ui/modal", modal: null });
                if (previousFocus) {
                    this.setFocus(previousFocus);
                }
                await this.switchSessionModel({ ...nextOptions, model: modal.modelItem?.id || sessionOptions.model });
                return;
            }
            await this.openSessionAgentPicker(nextOptions, previousFocus);
            return;
        }
        if (modal.type === "sessionAgentPicker") {
            const item = modal.items?.[modal.selectedIndex || 0];
            // A called-only agent is rendered so the package's composition is
            // visible, but starting one cold is not a thing you can do. Refuse
            // here rather than letting the create fail after the dialog closes.
            if (item && item.kind !== "generic" && item.supportsDirectStart === false) {
                this.dispatch({
                    type: "ui/status",
                    text: `${item.title || item.agentName} is created by another agent and cannot be started on its own`,
                });
                return;
            }
            const block = sandboxTabBlock(dialogSandbox(modal));
            if (block) {
                this.showSessionDialogTab("sandbox");
                this.dispatch({ type: "ui/status", text: block });
                return;
            }
            // Every create from the picker names the selected identity, the default included. A list that could not be
            // read, or an identity the row may not use, creates nothing: no other identity is assumed.
            let identityOptions = {};
            if (modal.identity) {
                const view = identityPickerView(modal.identity, item);
                if (!view.canCreate) {
                    this.dispatch({ type: "ui/status", text: `${view.refusal} The session was not created.` });
                    return;
                }
                identityOptions = { identityId: view.selectedId };
            }
            const previousFocus = modal.previousFocus;
            const modalSnapshot = { ...modal, error: null };
            const selection = selectedSandboxChoice(dialogSandbox(modal))?.selection;
            const sessionOptions = { ...(modal.sessionOptions || {}), ...(selection ? { toolsSandbox: selection } : {}) };
            // Close immediately (matching main's New session UX for Worker and
            // happy-path users); reopen with preserved choices and coded refusal if create fails.
            this.dispatch({ type: "ui/modal", modal: null });
            if (previousFocus) {
                this.setFocus(previousFocus);
            }
            const capture = { error: null };
            let created = null;
            if (!item || item.kind === "generic") {
                created = await this.createSession({ ...sessionOptions, ...identityOptions }, { _captureError: capture });
            } else if (item.kind === "workflow") {
                // Stage 2.3 (P2, D8): a package's Workflow Definition: a session that runs it, on the model chosen in the model step
                // (else the deployment's default; the card's suggestion is shown, never applied unasked).
                created = await this.createSessionForWorkflow(item.ref, { ...sessionOptions, ...identityOptions }, { _captureError: capture });
            } else {
                created = await this.createSessionForAgent(item.agentName, {
                    ...sessionOptions,
                    ...(item.title ? { title: item.title } : {}),
                    ...(item.splash ? { splash: item.splash } : {}),
                    ...(item.splashMobile ? { splashMobile: item.splashMobile } : {}),
                    ...(item.initialPrompt ? { initialPrompt: item.initialPrompt } : {}),
                    ...identityOptions,
                }, { _captureError: capture });
            }
            if (!created && capture.error && !this.getState().ui.modal) {
                const isAboutSandbox = isToolsSandboxRefusalCode(capture.error.code);
                const refusal = isAboutSandbox || (sessionOptions.toolsSandbox && sessionOptions.toolsSandbox.kind !== "null")
                    ? formatToolsSandboxRefusal(capture.error)
                    : { code: null, message: capture.error?.message || "Failed to create session", retryable: false, retryHint: null };
                const refused = isAboutSandbox ? { force: true, mustChoose: defaultSandboxRefused(sessionOptions, refusal) } : modal.refused;
                this.dispatch({
                    type: "ui/modal",
                    modal: { ...modalSnapshot, error: refusal, tab: isAboutSandbox ? "sandbox" : null, ...(refused ? { refused } : {}) },
                });
                if (isAboutSandbox) {
                    await this._readSandboxTab((next) => this._patchSandboxTab(next), { selection: sessionOptions.toolsSandbox, ...refused });
                } else await this._resumeSandboxTab();
            }
            return;
        }
        if (modal.type === "logFilter") {
            this.closeModal();
            return;
        }
        if (modal.type === "historyFormat") {
            this.closeModal();
            return;
        }
        if (modal.type === "artifactPicker") {
            await this.downloadArtifactModalSelection();
        }
    }

    openLogFilter() {
        const previousFocus = this.getState().ui.focusRegion;
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "logFilter",
                title: "Log Filters",
                previousFocus,
                selectedIndex: 0,
                items: [
                    {
                        id: "source",
                        label: "Source nodes",
                        description: "Choose whether the log pane shows logs from all nodes or only the current orchestration.",
                        options: [
                            { id: "allNodes", label: "All nodes" },
                            { id: "currentOrchestration", label: "Current orchestration" },
                        ],
                    },
                    {
                        id: "level",
                        label: "Levels",
                        description: "Filter logs by severity/verbosity level.",
                        options: [
                            { id: "all", label: "All" },
                            { id: "info", label: "Info" },
                            { id: "warn", label: "Warn" },
                            { id: "error", label: "Error" },
                            { id: "debug", label: "Debug" },
                            { id: "trace", label: "Trace" },
                        ],
                    },
                    {
                        id: "format",
                        label: "Format",
                        description: "Raw shows the structured time/node/level summary. Pretty shows the cleaned message text, colored by orchestration vs activity.",
                        options: [
                            { id: "pretty", label: "Pretty text" },
                            { id: "raw", label: "Raw summary" },
                        ],
                    },
                ],
            },
        });
        this.dispatch({ type: "ui/status", text: "Tab/Shift-Tab switch filters · Up/Down change values · Enter close · Esc cancel" });
    }

    openHistoryFormat() {
        const previousFocus = this.getState().ui.focusRegion;
        this.dispatch({
            type: "ui/modal",
            modal: {
                type: "historyFormat",
                title: "Execution History Format",
                previousFocus,
                selectedIndex: 0,
                items: [
                    {
                        id: "format",
                        label: "Format",
                        description: "Pretty prints a human-readable view with colored event kinds. Raw JSON shows the full event objects.",
                        options: [
                            { id: "pretty", label: "Pretty text" },
                            { id: "raw", label: "Raw JSON" },
                        ],
                    },
                ],
            },
        });
        this.dispatch({ type: "ui/status", text: "Up/Down change format · Enter close · Esc cancel" });
    }

    toggleLogTail() {
        const logs = this.getState().logs;
        if (!logs.available) {
            this.dispatch({
                type: "ui/status",
                text: logs.availabilityReason || "Log tailing is not available in this environment",
            });
            return;
        }

        if (logs.tailing) {
            this.detachLogStream();
            if (typeof this.transport.stopLogTail === "function") {
                this.transport.stopLogTail().catch(() => {});
            }
            this.dispatch({ type: "logs/tailing", tailing: false });
            this.dispatch({ type: "ui/status", text: "Log tailing stopped" });
            return;
        }

        if (typeof this.transport.startLogTail !== "function") {
            this.dispatch({ type: "ui/status", text: "Log tailing is not supported by this transport" });
            return;
        }

        this.logUnsubscribe = this.transport.startLogTail((entryOrBatch) => {
            const entries = Array.isArray(entryOrBatch) ? entryOrBatch : [entryOrBatch];
            if (entries.length > 0) {
                this.dispatch({ type: "logs/append", entries });
            }
        });
        this.dispatch({ type: "logs/tailing", tailing: true });
        this.dispatch({ type: "ui/status", text: "Log tailing started" });
    }

    async sendPrompt() {
        const sendOwnership = this.captureComposerDraftOwnership();
        let state = this.getState();
        let sessionId = state.sessions.activeSessionId;
        if (!sessionId) {
            try {
                sessionId = await this.ensureComposerDefaultSessionId();
            } catch {
                return;
            }
            // Session creation is shared with attachment selection. Re-read
            // everything after it settles: an attachment intent may have joined
            // the same promise and must finish before this draft can be sent.
            state = this.getState();
        }
        if (this.isPromptUploadInFlight(sessionId)) {
            this.setSessionStatus(sessionId, "Wait for the attachment upload to finish before sending");
            return;
        }

        const ownedDraft = this.resolvePromptDraftForSession(sessionId, sendOwnership);
        const rawPrompt = ownedDraft.prompt;
        const promptAttachments = ownedDraft.attachments;
        const attachmentSessionId = promptAttachments[0]?.sessionId || null;
        const prompt = expandPromptAttachments(rawPrompt, promptAttachments);
        if (attachmentSessionId) {
            sessionId = attachmentSessionId;
            if (state.sessions.activeSessionId !== attachmentSessionId) {
                await this.loadSession(attachmentSessionId);
                state = this.getState();
            }
        }
        let activeSession = sessionId ? state.sessions.byId[sessionId] || null : null;
        if (sessionId && !activeSession) {
            activeSession = this.getState().sessions.byId[sessionId] || null;
        }
        if (activeSession?.sessionKind === "workflow") {
            this.dispatch({ type: "ui/status", text: "Workflow session" });
            return;
        }
        // A session in a workflow agent state's subtree takes no prompt or answer from a person (the server refuses it
        // too): the draft is kept, and nothing is queued or sent.
        const inputNote = selectWorkflowInputNote(this.getState(), sessionId);
        if (inputNote) {
            this.dispatch({ type: "ui/status", text: inputNote });
            return;
        }
        // While the server is asked whether a person may send input here, or after that check failed, nothing is sent and
        // the draft is kept (owner decision q18); after a failed check, this asks again.
        const inputCheck = selectWorkflowInputCheck(this.getState(), sessionId);
        if (inputCheck) {
            if (inputCheck === "failed") this.ensureWorkflowInputPolicy(sessionId).catch(() => {});
            this.dispatch({ type: "ui/status", text: inputCheck === "failed" ? "Checking again whether you can send messages here…" : WORKFLOW_INPUT_CHECKING_TEXT });
            return;
        }
        // Empty Enter on a session with pending outbox items forces an immediate
        // dispatch of any pending merge group; this is the "send batch" affordance.
        // Staged image attachments make an empty prompt sendable (a default
        // caption is filled in below), so they bypass this early return.
        const hasStagedImages = promptAttachments.some((a) => a?.kind === "image");
        if (!prompt.trim() && !hasStagedImages) {
            if (sessionId && this.getPendingOutboxItems(sessionId).length > 0) {
                await this.dispatchPendingOutbox(sessionId).catch(() => {});
            }
            return;
        }

        this.dispatch({ type: "sessions/used", sessionId });
        const activePendingQuestion = activeSession?.pendingQuestion || null;
        const answeringPendingQuestion = Boolean(activePendingQuestion?.question);
        const promptEdit = this.getPromptEditSessionMatch(sessionId);

        // If we're editing a pending item, the editor text already mutates that
        // item in place via setPrompt. Just clear the editor and dispatch.
        if (promptEdit) {
            const selectedOutboxItem = this.getSessionOutbox(sessionId)
                .find((item) => item.id === promptEdit.itemId);
            if (selectedOutboxItem?.phase === "queued" || selectedOutboxItem?.phase === "cancelling") {
                this.exitPendingPromptEdit({ restoreDraft: true });
                return;
            }
            this.clearSentPromptDraft(sessionId, ownedDraft);
            await this.dispatchPendingOutbox(sessionId).catch(() => {});
            return;
        }

        // Pending questions still take the direct sendAnswer path — answers are
        // an orchestration-level reply, not a user message, and don't merge.
        if (answeringPendingQuestion && typeof this.transport.sendAnswer === "function") {
            const answeredAt = Date.now();
            const answeredPendingQuestion = {
                ...activePendingQuestion,
                answer: prompt,
                answeredAt,
                pendingPhase: "pending",
            };
            this.clearSentPromptDraft(sessionId, ownedDraft);
            if (promptAttachments.some((attachment) => attachment?.kind !== "image")) {
                this.setSessionStatus(sessionId, "");
            }
            this.dispatch({
                type: "sessions/merged",
                session: {
                    sessionId,
                    pendingQuestion: null,
                    answeredPendingQuestion,
                },
            });
            this.dispatch({ type: "ui/status", text: "Sending answer..." });
            try {
                await this.transport.sendAnswer(sessionId, prompt, { expectedQuestion: {
                    question: activePendingQuestion.question,
                    ...(Number.isSafeInteger(activePendingQuestion.iteration) ? { iteration: activePendingQuestion.iteration } : {}),
                } });
                this.dispatch({
                    type: "sessions/merged",
                    session: {
                        sessionId,
                        answeredPendingQuestion: {
                            ...answeredPendingQuestion,
                            pendingPhase: "queued",
                        },
                    },
                });
                this.scheduleSessionDetailSync(sessionId, 100);
                this.syncSessionEvents(sessionId).catch(() => {});
                this.scheduleSessionsRefresh(1000);
                this.dispatch({ type: "ui/status", text: "Answer sent" });
            } catch (error) {
                this.dispatch({
                    type: "sessions/merged",
                    session: { sessionId, answeredPendingQuestion: null },
                });
                this.dispatch({
                    type: "sessions/merged",
                    session: { sessionId, pendingQuestion: activePendingQuestion },
                });
                this.restorePromptDraft(sessionId, ownedDraft);
                this.dispatch({ type: "ui/status", text: error?.message || String(error) });
            }
            return;
        }

        // Universal path: every user message goes through the local outbox first.
        // The dispatcher coalesces synchronous sends into one durable enqueue.
        // We still `await` the dispatcher so callers (and tests) that `await
        // sendPrompt()` see the durable enqueue completed before they observe
        // outbox state. Sends that fire in the same tick (e.g. multiple
        // `controller.sendPrompt()` calls without intervening `await`s) still
        // merge because the second call enters before the first dispatcher
        // microtask runs.
        //
        // Image attachments upload FIRST (artifact = source of truth), then the
        // message references them by filename. A failed upload keeps the prompt
        // and the staged images — a message never goes out half-attached.
        // The composer keeps its text and images until an upload ends, so any
        // submit meanwhile would send the same message again.
        const pendingImages = promptAttachments.filter((a) => a?.kind === "image");
        let attachmentRefs = null;
        if (pendingImages.length > 0) {
            const needsUpload = pendingImages.some((a) => a.file);
            if (needsUpload && typeof this.transport.uploadArtifactFromFile !== "function") {
                this.dispatch({ type: "ui/status", text: "This transport does not support image attachments." });
                return;
            }
            const uploadGeneration = this.beginPromptUpload(sessionId, pendingImages.length, "image-send");
            const uploadItem = this.buildOutboxItem("", "pending");
            this.setSessionStatus(sessionId, `Uploading ${pendingImages.length} image${pendingImages.length > 1 ? "s" : ""}...`);
            try {
                attachmentRefs = await this.uploadPendingImageAttachments(sessionId, pendingImages, uploadItem.id);
                this.setSessionStatus(sessionId, "");
            } catch (error) {
                this.setSessionStatus(sessionId, `Image upload failed: ${error?.message || error}`);
                return;
            } finally {
                this.endPromptUpload(sessionId, uploadGeneration);
            }
        }
        const outboundPrompt = prompt.trim()
            ? prompt
            : (attachmentRefs && attachmentRefs.length > 0 ? "See the attached image(s)." : prompt);
        this.queuePromptInOutbox(sessionId, outboundPrompt, attachmentRefs ? { attachments: attachmentRefs } : null);
        // Clear what was sent; keep a draft or images added during an upload.
        this.clearSentPromptDraft(sessionId, ownedDraft);
        if (promptAttachments.some((attachment) => attachment?.kind !== "image")) {
            this.setSessionStatus(sessionId, "");
        }
        await this.dispatchPendingOutbox(sessionId).catch(() => {});
    }

    setPrompt(prompt, promptCursor = String(prompt || "").length) {
        const nextPrompt = String(prompt || "");
        const nextCursor = Math.max(0, Math.min(
            Number.isFinite(promptCursor) ? promptCursor : nextPrompt.length,
            nextPrompt.length,
        ));
        const currentUi = this.getState().ui;
        if (currentUi.prompt === nextPrompt && currentUi.promptCursor === nextCursor) {
            return;
        }
        if (currentUi.promptEdit?.sessionId && currentUi.promptEdit?.itemId) {
            const items = this.getSessionOutbox(currentUi.promptEdit.sessionId);
            const nextItems = items.map((item) => (
                item.id === currentUi.promptEdit.itemId && item.phase === "pending"
                    && item.attempted !== true
                    ? { ...item, text: nextPrompt }
                    : item
            ));
            this.setSessionOutboxItems(currentUi.promptEdit.sessionId, nextItems);
        }
        this.dispatch({ type: "ui/prompt", prompt: nextPrompt, promptCursor: nextCursor });
        this.updateComposerDefaultDraftOwnership();
        this.syncPromptReferenceBrowser();
    }

    setPromptCursor(promptCursor) {
        const prompt = this.getState().ui.prompt || "";
        this.setPrompt(prompt, promptCursor);
    }

    insertPromptText(text) {
        const state = this.getState().ui;
        const next = insertPromptTextAtCursor(state.prompt, state.promptCursor, text);
        this.setPrompt(next.prompt, next.cursor);
    }

    appendPromptChar(ch) {
        this.insertPromptText(ch);
    }

    deletePromptChar() {
        const state = this.getState().ui;
        const next = deletePromptCharBackward(state.prompt, state.promptCursor);
        this.setPrompt(next.prompt, next.cursor);
    }

    deletePromptWordBackward() {
        const state = this.getState().ui;
        const next = deletePromptWordBackward(state.prompt, state.promptCursor);
        this.setPrompt(next.prompt, next.cursor);
    }

    movePromptCursor(delta) {
        const state = this.getState().ui;
        this.setPrompt(state.prompt, clampPromptCursor(state.prompt, state.promptCursor + delta));
    }

    movePromptCursorWord(direction) {
        const state = this.getState().ui;
        this.setPrompt(state.prompt, movePromptCursorByWord(state.prompt, state.promptCursor, direction));
    }

    movePromptCursorVertical(direction) {
        const state = this.getState().ui;
        const nextCursor = movePromptCursorVertically(state.prompt, state.promptCursor, direction);
        if (nextCursor !== state.promptCursor) {
            this.setPrompt(state.prompt, nextCursor);
            return;
        }
        if (direction < 0 && this.selectPreviousPendingPrompt()) return;
        if (direction > 0 && this.selectNextPendingPrompt()) return;
        this.setPrompt(state.prompt, nextCursor);
    }

    getCurrentLayout(overrides = {}) {
        const layoutState = this.getState().ui.layout || {};
        const uiState = this.getState().ui;
        const prompt = overrides.prompt ?? uiState.prompt;
        return computeLegacyLayout({
            width: overrides.width ?? layoutState.viewportWidth ?? 120,
            height: overrides.height ?? layoutState.viewportHeight ?? 40,
        },
        overrides.paneAdjust ?? layoutState.paneAdjust ?? 0,
        overrides.promptRows ?? uiState.promptRows ?? getPromptInputRows(prompt),
        overrides.sessionPaneAdjust ?? layoutState.sessionPaneAdjust ?? 0,
        overrides.activityPaneAdjust ?? layoutState.activityPaneAdjust ?? 0,
        overrides.fullscreenPane ?? uiState.fullscreenPane ?? null);
    }

    getSessionListMaxRows(layout = this.getCurrentLayout()) {
        const paneHeight = layout.fullscreenPane === FOCUS_REGIONS.SESSIONS
            ? layout.bodyHeight
            : layout.sessionPaneHeight;
        return Math.max(3, paneHeight - 2);
    }

    setViewport(viewport = {}) {
        const nextWidth = Math.max(40, Number(viewport.width) || 120);
        const nextHeight = Math.max(18, Number(viewport.height) || 40);
        const currentLayout = this.getState().ui.layout || {};
        if (currentLayout.viewportWidth !== nextWidth || currentLayout.viewportHeight !== nextHeight) {
            this.dispatch({
                type: "ui/viewport",
                width: nextWidth,
                height: nextHeight,
            });
        }
        const nextLayout = this.getCurrentLayout({ width: nextWidth, height: nextHeight });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) {
            this.setFocus(safeFocus);
        }
    }

    setFocus(focusRegion) {
        // Carry the raw request alongside the normalized region: on a phone a
        // workspace region (sessions/chat) normalizes to inspector, and the
        // mobile follow-focus effect must not read that as "open diagnostics".
        this.dispatch({
            type: "ui/focus",
            focusRegion: normalizeFocusRegion(focusRegion, this.getCurrentLayout()),
            requestedFocusRegion: focusRegion,
        });
    }

    focusNext() {
        const layout = this.getCurrentLayout();
        const current = normalizeFocusRegion(this.getState().ui.focusRegion, layout);
        const order = getFocusOrderForLayout(layout);
        this.setFocus(cycleValue(order, current, 1));
    }

    focusPrev() {
        const layout = this.getCurrentLayout();
        const current = normalizeFocusRegion(this.getState().ui.focusRegion, layout);
        const order = getFocusOrderForLayout(layout);
        this.setFocus(cycleValue(order, current, -1));
    }

    focusLeft() {
        const layout = this.getCurrentLayout();
        const current = normalizeFocusRegion(this.getState().ui.focusRegion, layout);
        this.setFocus(getFocusLeftTarget(current, layout));
    }

    focusRight() {
        const layout = this.getCurrentLayout();
        const current = normalizeFocusRegion(this.getState().ui.focusRegion, layout);
        this.setFocus(getFocusRightTarget(current, layout));
    }

    adjustPaneSplit(delta) {
        const layoutState = this.getState().ui.layout || {};
        const viewportWidth = layoutState.viewportWidth ?? 120;
        const nextAdjust = Math.max(-viewportWidth, Math.min(viewportWidth, (layoutState.paneAdjust || 0) + delta));
        this.dispatch({
            type: "ui/paneAdjust",
            paneAdjust: nextAdjust,
        });
        const nextLayout = this.getCurrentLayout({ paneAdjust: nextAdjust });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) {
            this.setFocus(safeFocus);
        }
    }

    adjustSessionPaneSplit(delta) {
        const layoutState = this.getState().ui.layout || {};
        const currentLayout = this.getCurrentLayout();
        const bodyHeight = currentLayout.bodyHeight ?? (layoutState.viewportHeight ?? 40);
        // Allow the adjust to push past the per-pane minimums so the
        // collapse logic in computeLegacyLayout can fully hide one of the
        // two panes (mirrors adjustActivityPaneSplit).
        const nextAdjust = Math.max(-bodyHeight, Math.min(bodyHeight, (layoutState.sessionPaneAdjust || 0) + delta));
        this.dispatch({
            type: "ui/sessionPaneAdjust",
            sessionPaneAdjust: nextAdjust,
        });
        const nextLayout = this.getCurrentLayout({ sessionPaneAdjust: nextAdjust });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) {
            this.setFocus(safeFocus);
        }
    }

    adjustActivityPaneSplit(delta) {
        const layoutState = this.getState().ui.layout || {};
        const currentLayout = this.getCurrentLayout();
        const bodyHeight = currentLayout.bodyHeight ?? (layoutState.viewportHeight ?? 40);
        const nextAdjust = Math.max(-bodyHeight, Math.min(bodyHeight, (layoutState.activityPaneAdjust || 0) + delta));
        this.dispatch({
            type: "ui/activityPaneAdjust",
            activityPaneAdjust: nextAdjust,
        });
        const nextLayout = this.getCurrentLayout({ activityPaneAdjust: nextAdjust });
        const currentFocus = this.getState().ui.focusRegion;
        const safeFocus = normalizeFocusRegion(currentFocus, nextLayout);
        if (safeFocus !== currentFocus) {
            this.setFocus(safeFocus);
        }
    }

    // Focus-aware vertical resize: [ / ] grow or shrink whichever pane is
    // focused. Sessions and chat share the left-column vertical split;
    // inspector and activity share the right-column vertical split. A positive
    // delta always grows the focused pane at the expense of its sibling.
    resizeFocusedPane(delta) {
        const focus = this.getState().ui.focusRegion;
        const layoutState = this.getState().ui.layout || {};
        const bodyHeight = this.getCurrentLayout().bodyHeight ?? (layoutState.viewportHeight ?? 40);
        const totalHeight = layoutState.viewportHeight ?? 40;
        // Bound the adjust so BOTH panes stay strictly ABOVE their collapse
        // thresholds (the collapse check is `<=`, hence the +1). A keyboard
        // resize then never hides a pane — which would drop it from the Tab
        // cycle — and never lands on a dead plateau. A positive delta grows the
        // focused pane.
        const clamp = (current, signed, min, max) => {
            const hi = Math.max(min, max);
            return Math.max(min, Math.min(hi, (current || 0) + signed));
        };
        if (focus === FOCUS_REGIONS.SESSIONS || focus === FOCUS_REGIONS.CHAT) {
            const base = getBaseSessionPaneHeight(bodyHeight);
            const minH = MIN_SESSION_PANE_HEIGHT + 1;
            const maxH = Math.min(getMaxSessionPaneHeight(totalHeight, bodyHeight), bodyHeight - MIN_CHAT_PANE_HEIGHT - 1);
            const signed = focus === FOCUS_REGIONS.CHAT ? -delta : delta;
            const next = clamp(layoutState.sessionPaneAdjust, signed, minH - base, maxH - base);
            this.dispatch({ type: "ui/sessionPaneAdjust", sessionPaneAdjust: next });
        } else if (focus === FOCUS_REGIONS.INSPECTOR || focus === FOCUS_REGIONS.ACTIVITY) {
            const base = Math.max(MIN_ACTIVITY_PANE_HEIGHT, Math.floor(bodyHeight * DEFAULT_ACTIVITY_PANE_RATIO));
            const minH = MIN_ACTIVITY_PANE_HEIGHT + 1;
            const maxH = bodyHeight - MIN_INSPECTOR_PANE_HEIGHT - 1;
            const signed = focus === FOCUS_REGIONS.INSPECTOR ? -delta : delta;
            const next = clamp(layoutState.activityPaneAdjust, signed, minH - base, maxH - base);
            this.dispatch({ type: "ui/activityPaneAdjust", activityPaneAdjust: next });
        }
    }

    getActiveSequenceCompletedTurns() {
        const state = this.getState();
        const sid = state.sessions.activeSessionId;
        if (!sid) return [];
        const history = state.history.bySessionId?.get?.(sid);
        const turns = [];
        const seen = new Set();
        for (const event of history?.events || []) {
            if (event?.eventType !== "session.turn_completed") continue;
            const turn = Number(event?.data?.turnIndex ?? event?.data?.iteration);
            if (!Number.isFinite(turn) || seen.has(turn)) continue;
            seen.add(turn);
            turns.push(turn);
        }
        turns.sort((a, b) => a - b);
        return turns;
    }

    // Move the sequence-tab turn cursor among completed turns. First press with
    // no selection lands on the latest turn; subsequent presses step.
    moveSequenceSelection(delta) {
        const turns = this.getActiveSequenceCompletedTurns();
        if (turns.length === 0) return;
        const at = turns.indexOf(Number(this.getState().ui.sequenceSelectedTurn));
        const index = at === -1
            ? turns.length - 1
            : Math.max(0, Math.min(turns.length - 1, at + delta));
        this.dispatch({ type: "ui/sequenceSelectedTurn", turn: turns[index] });
    }

    toggleSequenceTurnExpanded() {
        const turns = this.getActiveSequenceCompletedTurns();
        if (turns.length === 0) return;
        let selected = Number(this.getState().ui.sequenceSelectedTurn);
        if (!turns.includes(selected)) {
            selected = turns[turns.length - 1];
            this.dispatch({ type: "ui/sequenceSelectedTurn", turn: selected });
        }
        const expanded = Array.isArray(this.getState().ui.sequenceExpandedTurns)
            ? this.getState().ui.sequenceExpandedTurns.map(Number)
            : [];
        const next = expanded.includes(selected)
            ? expanded.filter((turn) => turn !== selected)
            : [...expanded, selected];
        this.dispatch({ type: "ui/sequenceExpandedTurns", turns: next });
    }

    nextInspectorTab() {
        const current = this.getState().ui.inspectorTab;
        const inspectorTab = cycleValue(INSPECTOR_TABS, current, 1);
        this.dispatch({
            type: "ui/inspectorTab",
            inspectorTab,
        });
        this.ensureInspectorData(inspectorTab).catch(() => {});
    }

    prevInspectorTab() {
        const inspectorTab = cycleValue(INSPECTOR_TABS, this.getState().ui.inspectorTab, -1);
        this.dispatch({
            type: "ui/inspectorTab",
            inspectorTab,
        });
        this.ensureInspectorData(inspectorTab).catch(() => {});
    }

    cycleInspectorTab() {
        this.nextInspectorTab();
    }

    toggleStatsView() {
        const modes = ["session", "fleet", "users"];
        const current = this.getState().ui.statsViewMode;
        const currentIndex = modes.includes(current) ? modes.indexOf(current) : 0;
        const statsViewMode = modes[(currentIndex + 1) % modes.length];
        this.setStatsViewMode(statsViewMode);
    }

    setStatsViewMode(statsViewMode) {
        this.dispatch({
            type: "ui/statsViewMode",
            statsViewMode,
        });
        if (this.getState().ui.inspectorTab === "stats") {
            this.ensureInspectorData("stats").catch(() => {});
        }
    }

    async selectInspectorTab(inspectorTab) {
        if (!INSPECTOR_TABS.includes(inspectorTab)) {
            // "As you" is a tab of an owner-bound session only.
            const { activeSessionId, byId } = this.getState().sessions;
            if (inspectorTab !== IDENTITY_TOOL_CALLS_TAB
                || !identityToolCallsTabVisible(byId?.[activeSessionId], this.transport, this.getState().auth?.principal)) return;
        }
        this.dispatch({
            type: "ui/inspectorTab",
            inspectorTab,
        });
        await this.ensureInspectorData(inspectorTab).catch(() => {});
    }

    async moveSession(delta) {
        const state = this.getState();
        const rows = selectSessionRows(state);
        if (rows.length === 0) return;
        // The highlighted row: a Terminated row the keyboard is on (R11), a selected Workflow row, else the active session (S4).
        const currentId = sessionListHighlightedId(state.sessions, rows) || rows[0].sessionId;
        const currentIndex = Math.max(0, rows.findIndex((row) => row.sessionId === currentId));
        const nextIndex = Math.max(0, Math.min(rows.length - 1, currentIndex + delta));
        const nextId = rows[nextIndex].sessionId;
        this.navigateToSession(nextId);
    }

    /**
     * Move the selection now; fetch the session once the movement settles.
     *
     * `loadSession` force-refetches history, syncs detail, re-attaches the live
     * event stream and refreshes the inspector — four round trips. Driving that
     * from every keypress meant scrolling a list of sessions fired a request
     * pair per row, and against a remote deployment the UI ran behind the
     * cursor by however long the network took. The highlight is local state and
     * moves immediately; only the fetching waits for the user to stop.
     *
     * A CLICK still loads immediately — that is a deliberate choice of one
     * session, not a scroll through many.
     */
    navigateToSession(sessionId) {
        if (!sessionId) return;
        // Plan 3 (R4, R11): onto a Terminated row the selection moves like onto a folder, but nothing loads: the active
        // session and its chat stay. A load still settling for the row the keyboard just left is kept.
        if (isTerminatedRowId(sessionId)) {
            this.dispatch({ type: "sessions/selected", sessionId });
            return;
        }
        // A Workflow row selects its session's chat (S4): the reducer maps it; choosing the session again clears the row.
        const sessions = this.getState().sessions;
        const target = workflowSelectionTarget(sessions.byId, sessionId);
        const ownerSessionId = target ? target.ownerId : sessionId;
        const rowChanged = target ? sessions.workflowRowId !== sessionId : Boolean(sessions.workflowRowId);
        if (sessions.activeSessionId !== ownerSessionId || rowChanged) {
            this.dispatch({ type: "sessions/selected", sessionId });
            if (sessions.activeSessionId !== ownerSessionId) {
                // Same per-session reset loadSession does, so the sequence tab does
                // not show another session's turn while the fetch is pending.
                this.dispatch({ type: "ui/sequenceExpandedTurns", turns: [] });
                this.dispatch({ type: "ui/sequenceSelectedTurn", turn: null });
            }
        } else if (sessions.selectedTerminatedRowId) {
            // Back from a Terminated row onto the row already on screen (R11): a choice of that row. The list highlight
            // moves back and the Terminated rows that hold it open (R7 a); the chat stays as it is. The load that settles
            // below only reads the session again and selects nothing, so it never reopens a row closed after this move.
            this.dispatch({ type: "sessions/listReselect" });
        }
        if (this.sessionNavSettleTimer) clearTimeout(this.sessionNavSettleTimer);
        this.sessionNavSettleTimer = setTimeout(() => {
            this.sessionNavSettleTimer = null;
            this.loadSession(sessionId).catch(() => {});
        }, SESSION_NAV_SETTLE_MS);
    }

    getSessionPageSize() {
        const layout = this.getCurrentLayout();
        const paneHeight = layout.fullscreenPane === FOCUS_REGIONS.SESSIONS
            ? layout.bodyHeight
            : layout.sessionPaneHeight;
        return Math.max(1, paneHeight - 3);
    }

    async moveSessionPage(deltaPages) {
        const pageSize = this.getSessionPageSize();
        await this.moveSession(pageSize * deltaPages);
    }

    inspectorUsesBottomScroll() {
        return INSPECTOR_BOTTOM_ANCHORED_TABS.has(this.getState().ui.inspectorTab);
    }

    paneUsesStickyBottomFollow(pane, state = this.getState()) {
        if (pane === "chat") return true;
        if (pane === "activity") return true;
        if (pane === "inspector") return state.ui.inspectorTab === "logs";
        return false;
    }

    isPaneFollowingBottom(pane, state = this.getState()) {
        if (!this.paneUsesStickyBottomFollow(pane, state)) return false;
        return state.ui.followBottom?.[pane] !== false;
    }

    getPaneVisualScrollOffset(pane, state = this.getState()) {
        const maxOffset = this.getPaneMaxScrollOffset(pane, state);
        const storedOffset = Math.max(0, Math.min(Number(state.ui.scroll?.[pane]) || 0, maxOffset));
        if (this.isPaneFollowingBottom(pane, state)) {
            return Math.max(0, maxOffset - storedOffset);
        }
        return storedOffset;
    }

    applyPaneVisualScrollOffset(pane, offset, options = {}, state = this.getState()) {
        const maxOffset = this.getPaneMaxScrollOffset(pane, state);
        // fromViewport: the offset was measured off the real DOM (scrollTop /
        // row height), which the browser has already bounded. Clamping it
        // against the CONTROLLER's max — counted in host render-metric rows, a
        // different unit — teleported the pane on the first wheel tick: one
        // 100px notch re-applied as metric-max × 16px, thousands of pixels
        // away. The two row spaces must never clamp each other.
        const nextOffset = options.fromViewport
            ? Math.max(0, Number(offset) || 0)
            : Math.max(0, Math.min(Number(offset) || 0, maxOffset));
        if (this.paneUsesStickyBottomFollow(pane, state)) {
            const followBottom = options.followBottom !== undefined
                ? Boolean(options.followBottom)
                : options.atBottom !== undefined
                    ? Boolean(options.atBottom)
                    : nextOffset >= maxOffset;
            // Keyboard / programmatic chat scroll moves away from whatever DOM
            // anchor a prior native scroll captured; drop it so a subsequent
            // resize or session switch cannot snap back to the stale anchor.
            if (pane === "chat" && !options.fromViewport) {
                const activeSessionId = state.sessions?.activeSessionId;
                if (activeSessionId && state.ui.chatScrollAnchorBySession?.[activeSessionId] != null) {
                    this.dispatch({ type: "ui/chatScrollAnchor", sessionId: activeSessionId, anchor: null });
                }
            }
            this.dispatch({ type: "ui/followBottom", pane, followBottom });
            this.dispatch({ type: "ui/scroll", pane, offset: followBottom ? 0 : nextOffset });
            return nextOffset;
        }

        this.dispatch({ type: "ui/scroll", pane, offset: nextOffset });
        return nextOffset;
    }

    updatePaneScrollFromViewport(pane, offset, options = {}) {
        const state = this.getState();
        if (this.paneUsesStickyBottomFollow(pane, state)) {
            this.applyPaneVisualScrollOffset(pane, offset, { ...options, fromViewport: true }, state);
            return;
        }
        this.scrollPaneTo(pane, offset);
    }

    setChatScrollAnchor(sessionId, anchor) {
        const resolved = sessionId || this.getState().sessions.activeSessionId;
        if (!resolved) return;
        this.dispatch({ type: "ui/chatScrollAnchor", sessionId: resolved, anchor: anchor || null });
    }

    getChatScrollAnchor(sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId) return null;
        return this.getState().ui.chatScrollAnchorBySession?.[sessionId] || null;
    }

    /**
     * Plan 3 (R11): the Terminated row the keyboard selection is on, while the list shows it selected; else null
     * (also after an empty-space deselect). The row commands then act on that row, never on the active session behind it.
     */
    selectedTerminatedRow(state = this.getState()) {
        const rowId = state.sessions.selectedTerminatedRowId;
        if (!rowId || state.sessions.listDeselected) return null;
        return sessionListHighlightedId(state.sessions, selectSessionRows(state)) === rowId ? rowId : null;
    }

    expandActiveSession() {
        const terminatedRow = this.selectedTerminatedRow();
        if (terminatedRow) {
            this.dispatch({ type: "sessions/terminatedOpen", parentSessionId: terminatedRowParentId(terminatedRow) });
            return;
        }
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) return;
        this.dispatch({ type: "sessions/expand", sessionId });
    }

    collapseActiveSession() {
        const terminatedRow = this.selectedTerminatedRow();
        if (terminatedRow) {
            this.dispatch({ type: "sessions/terminatedClose", parentSessionId: terminatedRowParentId(terminatedRow) });
            return;
        }
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) return;
        this.dispatch({ type: "sessions/collapse", sessionId });
    }

    scrollPane(pane, delta) {
        const state = this.getState();
        const maxOffset = this.getPaneMaxScrollOffset(pane, state);
        if (this.paneUsesStickyBottomFollow(pane, state)) {
            const current = this.getPaneVisualScrollOffset(pane, state);
            const nextOffset = Math.max(0, Math.min(current - delta, maxOffset));
            this.applyPaneVisualScrollOffset(pane, nextOffset, { followBottom: nextOffset >= maxOffset }, state);
            if (pane === "chat" && delta > 0) {
                if (current <= 0) {
                    this.handleChatTopHistoryScrollIntent(nextOffset).catch(() => {});
                } else if (nextOffset <= 0) {
                    this.armChatTopHistoryLoad();
                }
            } else if (pane === "chat" && delta < 0) {
                this.disarmChatTopHistoryLoad();
            }
            return;
        }
        const current = Math.max(0, Math.min(Number(state.ui.scroll?.[pane]) || 0, maxOffset));
        const nextOffset = Math.max(0, Math.min(current + delta, maxOffset));
        this.dispatch({ type: "ui/scroll", pane, offset: nextOffset });
        if (pane === "chat" && delta > 0) {
            if (current >= maxOffset) {
                this.handleChatTopHistoryScrollIntent(nextOffset).catch(() => {});
            } else if (nextOffset >= maxOffset) {
                this.armChatTopHistoryLoad();
            }
        } else if (pane === "chat" && delta < 0) {
            this.disarmChatTopHistoryLoad();
        }
    }

    scrollPaneTo(pane, offset) {
        const state = this.getState();
        const maxOffset = this.getPaneMaxScrollOffset(pane, state);
        const nextOffset = Math.max(0, Math.min(Number(offset) || 0, maxOffset));
        if (this.paneUsesStickyBottomFollow(pane, state)) {
            this.applyPaneVisualScrollOffset(pane, nextOffset, { followBottom: nextOffset >= maxOffset }, state);
            if (pane === "chat") {
                if (maxOffset > 0 && nextOffset <= 0) this.armChatTopHistoryLoad();
                else this.disarmChatTopHistoryLoad();
            }
            return;
        }
        this.dispatch({ type: "ui/scroll", pane, offset: nextOffset });
        if (pane === "chat") {
            if (maxOffset > 0 && nextOffset >= maxOffset) {
                this.armChatTopHistoryLoad();
            } else {
                this.disarmChatTopHistoryLoad();
            }
        }
    }

    armChatTopHistoryLoad() {
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) return;
        this.chatTopHistoryLoadArmed = true;
        this.chatTopHistoryLoadSessionId = sessionId;
    }

    disarmChatTopHistoryLoad() {
        this.chatTopHistoryLoadArmed = false;
        this.chatTopHistoryLoadSessionId = null;
    }

    async handleChatTopHistoryScrollIntent(requestedScrollOffset, options = {}) {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        if (!options.force && (!this.chatTopHistoryLoadArmed || this.chatTopHistoryLoadSessionId !== sessionId)) {
            this.armChatTopHistoryLoad();
            return;
        }

        await this.maybeAutoExpandActiveHistory(requestedScrollOffset, {
            pages: AUTO_HISTORY_SCROLL_PAGE_COUNT,
            preserveDomAnchor: options.preserveDomAnchor === true,
            onLoadStarted: options.onLoadStarted,
            // Always bypass the offset gate. Every caller of this method fires
            // only when the DOM scroller is already AT the top — a direct
            // measurement. The gate is a second, weaker guess that compares a
            // DOM-derived offset against `selectChatLines` metrics, i.e. the
            // TERMINAL wrapped-line count, which the rich renderer does not
            // use. On a session whose messages are long (tables, code blocks)
            // the terminal line count balloons far past the rich DOM's scroll
            // extent, so the gate could never open and older history was
            // unreachable — while a session of short messages worked fine.
            // The arm/fire handshake above still debounces the wheel path.
            force: true,
        });
    }

    /** True when the artifact preview has taken over the activity slot. */
    artifactPreviewOwnsActivitySlot(state = this.getState()) {
        return state.ui.inspectorTab === "files" && Boolean(state.files?.selectedArtifactId);
    }

    /** Inspector focus with the Files tab open = the artifact list is driving. */
    focusIsArtifactList(state = this.getState()) {
        return state.ui.focusRegion === FOCUS_REGIONS.INSPECTOR && state.ui.inspectorTab === "files";
    }

    getScrollablePaneForFocus() {
        const state = this.getState();
        const focus = state.ui.focusRegion;
        if (focus === FOCUS_REGIONS.CHAT) return "chat";
        if (focus === FOCUS_REGIONS.ACTIVITY) {
            // The preview occupies the activity slot while an artifact is
            // selected, so activity focus must scroll the PREVIEW. This is what
            // lets clicking the list and clicking the preview mean different
            // things: the list keeps inspector focus (arrows move the
            // selection) while the preview claims activity focus (arrows
            // scroll it).
            if (this.artifactPreviewOwnsActivitySlot(state)) return "filePreview";
            return "activity";
        }
        if (focus === FOCUS_REGIONS.INSPECTOR) {
            if (this.getState().ui.inspectorTab === "files") return "filePreview";
            return "inspector";
        }
        return null;
    }

    scrollCurrentPane(delta) {
        const pane = this.getScrollablePaneForFocus();
        if (!pane) return;
        if (this.paneUsesStickyBottomFollow(pane)) {
            this.scrollPane(pane, delta);
            return;
        }
        const inspectorUsesBottomScroll = pane === "inspector" && this.inspectorUsesBottomScroll();
        const usesTopScroll = pane === "inspector" || pane === "filePreview";
        this.scrollPane(pane, usesTopScroll && !inspectorUsesBottomScroll ? -delta : delta);
    }

    scrollCurrentPaneToTop() {
        const pane = this.getScrollablePaneForFocus();
        if (!pane) return;
        if (this.paneUsesStickyBottomFollow(pane)) {
            this.scrollPaneTo(pane, 0);
            return;
        }
        const inspectorUsesBottomScroll = pane === "inspector" && this.inspectorUsesBottomScroll();
        if (pane === "chat" || pane === "activity" || inspectorUsesBottomScroll) {
            this.scrollPaneTo(pane, Number.MAX_SAFE_INTEGER);
            return;
        }
        this.scrollPaneTo(pane, 0);
    }

    scrollCurrentPaneToBottom() {
        const pane = this.getScrollablePaneForFocus();
        if (!pane) return;
        if (this.paneUsesStickyBottomFollow(pane)) {
            this.applyPaneVisualScrollOffset(pane, Number.MAX_SAFE_INTEGER, { followBottom: true });
            return;
        }
        const inspectorUsesBottomScroll = pane === "inspector" && this.inspectorUsesBottomScroll();
        if (pane === "chat" || pane === "activity" || inspectorUsesBottomScroll) {
            this.scrollPaneTo(pane, 0);
            return;
        }
        this.scrollPaneTo(pane, Number.MAX_SAFE_INTEGER);
    }

    async expandActiveHistory() {
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) return;
        await this.expandSessionHistory(sessionId);
    }

    getActiveChatRenderMetrics(state = this.getState()) {
        const layout = this.getCurrentLayout();
        if (layout.leftHidden) {
            return {
                contentWidth: 20,
                contentHeight: 1,
                totalLines: 0,
            };
        }

        const contentWidth = Math.max(20, layout.leftWidth - 4);
        const contentHeight = Math.max(1, layout.chatPaneHeight - 2);
        const lines = selectChatLines(state, contentWidth);
        // The live "Working" strip and the queued-prompt overlay are both
        // pinned in the bottom-sticky region (matching the ChatPane render),
        // so the transcript scroll math must reserve them here — not inline.
        const bottomStickyLines = [
            ...selectOutboxOverlayLines(state, contentWidth),
            ...selectLiveActivityLines(state),
        ];
        const bottomStickyHeight = Math.min(
            Math.max(0, Math.floor(contentHeight * 0.34)),
            countWrappedRenderableLines(bottomStickyLines, contentWidth),
        );
        const totalLines = countWrappedRenderableLines(lines, contentWidth);
        return {
            contentWidth,
            contentHeight: Math.max(1, contentHeight - bottomStickyHeight),
            totalLines,
        };
    }

    getActivityRenderMetrics(state = this.getState()) {
        const layout = this.getCurrentLayout();
        if (layout.rightHidden || layout.activityHidden) {
            return {
                contentWidth: 20,
                contentHeight: 1,
                totalLines: 0,
            };
        }

        const contentWidth = Math.max(20, layout.rightWidth - 4);
        const contentHeight = Math.max(1, layout.activityPaneHeight - 2);
        const activeSessionId = state.sessions.activeSessionId;
        const selectorState = {
            sessions: {
                activeSessionId,
                byId: activeSessionId
                    ? { [activeSessionId]: state.sessions.byId[activeSessionId] || null }
                    : {},
            },
            history: {
                bySessionId: activeSessionId
                    ? new Map([[activeSessionId, state.history.bySessionId.get(activeSessionId) || null]])
                    : new Map(),
            },
        };
        const activity = selectActivityPane(selectorState);
        return {
            contentWidth,
            contentHeight,
            totalLines: countWrappedRenderableLines(activity.lines, contentWidth),
        };
    }

    getInspectorRenderMetrics(state = this.getState()) {
        const layout = this.getCurrentLayout();
        if (layout.rightHidden || layout.inspectorHidden) {
            return {
                contentWidth: 20,
                contentHeight: 1,
                stickyLineCount: 0,
                totalLines: 0,
            };
        }

        const contentWidth = Math.max(20, layout.rightWidth - 4);
        const activeSessionId = state.sessions.activeSessionId;
        const activeOrchestration = activeSessionId
            ? state.orchestration.bySessionId?.[activeSessionId] || null
            : null;
        const selectorState = {
            branding: state.branding,
            sessions: {
                activeSessionId,
                byId: state.sessions.byId,
                flat: state.sessions.flat,
            },
            history: {
                bySessionId: state.history.bySessionId,
            },
            orchestration: {
                bySessionId: activeSessionId && activeOrchestration
                    ? { [activeSessionId]: activeOrchestration }
                    : {},
            },
            logs: state.logs,
            sessionStats: state.sessionStats,
            fleetStats: state.fleetStats,
            ui: {
                inspectorTab: state.ui.inspectorTab,
                statsViewMode: state.ui.statsViewMode,
            },
            executionHistory: state.executionHistory,
        };
        const inspector = selectInspector(selectorState, { width: contentWidth });
        const tabLine = inspector.tabs.map((tab) => ({
            text: tab === inspector.activeTab ? `[${tab}] ` : `${tab} `,
            color: tab === inspector.activeTab ? "magenta" : "gray",
            bold: tab === inspector.activeTab,
        }));
        const normalizedLines = (inspector.lines || []).map((line) => (typeof line === "string"
            ? { text: line, color: "white" }
            : line));
        const stickyLines = inspector.activeTab === "sequence"
            ? [
                tabLine,
                ...((inspector.stickyLines || []).map((line) => (typeof line === "string"
                    ? { text: line, color: "white" }
                    : line))),
            ]
            : [];
        const bodyLines = inspector.activeTab === "sequence"
            ? normalizedLines
            : [tabLine, ...normalizedLines];
        return {
            contentWidth,
            contentHeight: Math.max(1, layout.inspectorPaneHeight - 2),
            stickyLineCount: countWrappedRenderableLines(stickyLines, contentWidth),
            totalLines: countWrappedRenderableLines(bodyLines, contentWidth),
        };
    }

    getFilePreviewRenderMetrics(state = this.getState()) {
        const layout = this.getCurrentLayout();
        if ((layout.rightHidden || layout.inspectorHidden) && !state.files?.fullscreen) {
            return {
                contentWidth: 20,
                contentHeight: 1,
                totalLines: 0,
            };
        }

        const fullscreen = state.ui.inspectorTab === "files" && Boolean(state.files?.fullscreen);
        const width = fullscreen ? layout.totalWidth : layout.rightWidth;
        const height = fullscreen ? Math.max(10, layout.bodyHeight) : layout.inspectorPaneHeight;
        const outerContentWidth = Math.max(20, width - 4);
        const previewWidth = Math.max(8, outerContentWidth - 4);

        const activeSessionId = state.sessions.activeSessionId;
        const activeSession = activeSessionId ? state.sessions.byId[activeSessionId] || null : null;
        const selectorState = {
            sessions: {
                activeSessionId,
                byId: activeSessionId && activeSession
                    ? { [activeSessionId]: activeSession }
                    : {},
                flat: state.sessions.flat,
            },
            files: {
                bySessionId: state.files.bySessionId,
                fullscreen: Boolean(state.files.fullscreen),
                selectedArtifactId: state.files.selectedArtifactId,
                filter: state.files.filter,
            },
            ui: {
                scroll: {
                    filePreview: state.ui.scroll.filePreview,
                },
            },
        };
        const filesView = selectFilesView(selectorState, {
            listWidth: previewWidth,
            previewWidth,
        });
        const availablePanelsHeight = Math.max(9, height - 4);
        const maxListPanelHeight = Math.max(5, Math.min(10, Math.floor(availablePanelsHeight * 0.35)));
        let listPanelHeight = Math.max(5, Math.min(maxListPanelHeight, (filesView.listBodyLines || []).length + 2));
        let previewPanelHeight = Math.max(5, availablePanelsHeight - listPanelHeight - 1);
        const minPreviewPanelHeight = 8;
        if (previewPanelHeight < minPreviewPanelHeight) {
            const deficit = minPreviewPanelHeight - previewPanelHeight;
            listPanelHeight = Math.max(5, listPanelHeight - deficit);
            previewPanelHeight = Math.max(5, availablePanelsHeight - listPanelHeight - 1);
        }
        return {
            contentWidth: previewWidth,
            contentHeight: Math.max(1, previewPanelHeight - 2),
            totalLines: countWrappedRenderableLines(filesView.previewLines, previewWidth),
        };
    }

    getPaneMaxScrollOffset(pane, state = this.getState()) {
        if (!pane) return 0;
        if (pane === "chat") {
            const metrics = this.getActiveChatRenderMetrics(state);
            return Math.max(0, metrics.totalLines - metrics.contentHeight);
        }
        if (pane === "activity") {
            const metrics = this.getActivityRenderMetrics(state);
            return Math.max(0, metrics.totalLines - metrics.contentHeight);
        }
        if (pane === "inspector") {
            const metrics = this.getInspectorRenderMetrics(state);
            const stickyLineCount = Math.min(metrics.contentHeight, metrics.stickyLineCount || 0);
            const scrollableHeight = Math.max(0, metrics.contentHeight - stickyLineCount);
            return Math.max(0, metrics.totalLines - scrollableHeight);
        }
        if (pane === "filePreview") {
            const metrics = this.getFilePreviewRenderMetrics(state);
            return Math.max(0, metrics.totalLines - metrics.contentHeight);
        }
        return 0;
    }

    async maybeAutoExpandActiveHistory(targetOffset, options = {}) {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const currentHistory = state.history.bySessionId.get(sessionId);
        if (!currentHistory?.hasOlderEvents) return;
        if (this.sessionHistoryExpansionLoads.has(sessionId)) return;
        if (Number(currentHistory.loadedEventCount || 0) >= AUTO_HISTORY_EVENT_SOFT_CAP) {
            this.dispatch({
                type: "ui/status",
                text: "Reached automatic history limit. Press e to load more older CMS events.",
            });
            return;
        }

        // The scroll-position gate compares a DOM-derived target offset with
        // ui-core render metrics, and the two disagree on narrow viewports.
        // Skip it when the caller vouches for the gesture (options.force: an
        // explicit touch pull at the top of the pane) or when the transcript
        // has no real chat messages (splash-only: tall art inflates
        // totalLines past the viewport, so the gate can never pass).
        const hasChatMessages = Array.isArray(currentHistory?.chat) && currentHistory.chat.length > 0;
        if (!options.force && hasChatMessages) {
            const { contentHeight, totalLines } = this.getActiveChatRenderMetrics(state);
            const maxOffset = Math.max(0, totalLines - contentHeight);
            if (targetOffset < maxOffset) return;
        }

        const load = this.expandSessionHistory(sessionId, {
            requestedScrollOffset: targetOffset,
            autoTriggered: true,
            pages: options.pages,
            preserveDomAnchor: options.preserveDomAnchor === true,
            // Chat-driven pull: page backward over renderable message types
            // only, so each page is transcript instead of raw event noise.
            eventTypes: CHAT_HISTORY_EVENT_TYPES,
        });
        options.onLoadStarted?.();
        await load;
    }

    async expandSessionHistory(sessionId, options = {}) {
        if (!sessionId) return;
        if (this.sessionHistoryExpansionLoads.has(sessionId)) {
            return this.sessionHistoryExpansionLoads.get(sessionId);
        }

        const stateBefore = this.getState();
        const currentHistory = stateBefore.history.bySessionId.get(sessionId);
        const currentLimit = Math.max(
            DEFAULT_HISTORY_EVENT_LIMIT,
            Number(currentHistory?.loadedEventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
        );
        const pageLimit = DEFAULT_HISTORY_EVENT_LIMIT;
        const oldestSeq = Array.isArray(currentHistory?.events) && currentHistory.events.length > 0
            ? Number(currentHistory.events[0]?.seq || 0)
            : 0;

        if (!currentHistory?.hasOlderEvents || oldestSeq <= 1) {
            this.dispatch({
                type: "ui/status",
                text: "Already showing the oldest loaded history",
            });
            return;
        }

        const preserveChatView = sessionId === stateBefore.sessions.activeSessionId;
        const previousScrollOffset = Number(options.requestedScrollOffset ?? stateBefore.ui.scroll?.chat ?? 0);
        const previousRenderedLines = preserveChatView
            ? this.getActiveChatRenderMetrics(stateBefore).totalLines
            : 0;

        const loadPromise = (async () => {
            let history;
            const pagesToLoad = Math.max(1, Math.floor(Number(options.pages) || 1));
            // Optional server-side type filter (chat pull passes the renderable
            // message types). A short/empty filtered page means the transcript
            // is complete, so exhausting it clears hasOlderEvents like a raw
            // page would. Servers without filter support return unfiltered
            // pages, which this loop already handles (today's raw paging).
            const eventTypes = Array.isArray(options.eventTypes) && options.eventTypes.length > 0
                ? options.eventTypes
                : undefined;
            if (typeof this.transport.getSessionEventsBefore === "function" && oldestSeq > 0) {
                const olderEvents = [];
                let hasOlderEvents = true;
                let pageOldestSeq = oldestSeq;
                let loadedCount = Number(currentHistory.loadedEventCount || 0);
                for (let pageIndex = 0; pageIndex < pagesToLoad && hasOlderEvents; pageIndex += 1) {
                    if (loadedCount >= AUTO_HISTORY_EVENT_SOFT_CAP) break;
                    const page = await this.transport.getSessionEventsBefore(sessionId, pageOldestSeq, pageLimit, eventTypes);
                    if (!Array.isArray(page) || page.length === 0) {
                        hasOlderEvents = false;
                        break;
                    }
                    olderEvents.unshift(...page);
                    pageOldestSeq = Number(page[0]?.seq || 0);
                    loadedCount = currentHistory.events.length + olderEvents.length;
                    hasOlderEvents = page.length >= pageLimit && pageOldestSeq > 1;
                }
                // The session stays live during the reads: merge into the window
                // as it is now, never write back the one the reads started from.
                const latest = this.getState().history.bySessionId.get(sessionId);
                const current = latest?.events ? latest : currentHistory;
                const currentSeqs = new Set(current.events.map((event) => event.seq));
                // A window that shares no event with the starting one was loaded
                // again further on; these pages would leave a hole before it.
                if (!currentHistory.events.some((event) => Number.isFinite(event.seq) && currentSeqs.has(event.seq))) return;
                // A page can split an assistant message from its turn boundary;
                // the merge reclassifies the combined durable window.
                history = { ...current, hasOlderEvents };
                if (olderEvents.length > 0) {
                    history = mergeHistoryEvents(history, [...olderEvents, ...currentHistory.events]);
                    history.loadedEventLimit = history.events.length;
                    history.loadedEventCount = history.events.length;
                }
            } else {
                const nextLimit = getNextHistoryEventLimit(currentLimit);
                if (nextLimit <= currentLimit) {
                    this.dispatch({
                        type: "ui/status",
                        text: currentHistory?.hasOlderEvents
                            ? `Already showing a large recent history window (${currentLimit} events)`
                            : "Already showing the oldest loaded history",
                    });
                    return;
                }
                const events = await this.transport.getSessionEvents(sessionId, undefined, nextLimit);
                history = {
                    ...buildHistoryModel(events, { requestedLimit: nextLimit }),
                    lastSeq: events[events.length - 1]?.seq || 0,
                };
                // Keep what the live stream added during the read.
                for (const event of this.getState().history.bySessionId.get(sessionId)?.events || []) {
                    if (event.seq > history.lastSeq) history = appendEventToHistory(history, event);
                }
            }
            history = preserveNativeTaskProgress(history, this.getState().history.bySessionId.get(sessionId), sessionId);
            this.batch(() => {
                this.dispatch({
                    type: "history/set",
                    sessionId,
                    history,
                });
                for (const event of history?.events || []) {
                    this.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
                }
            });

            const hadChatBefore = Array.isArray(currentHistory?.chat) && currentHistory.chat.length > 0;
            if (preserveChatView && !hadChatBefore) {
                // The splash (or an empty transcript) was showing — there is no
                // reading position to preserve, so land on the latest messages
                // instead of wherever the offset math would leave the view.
                this.dispatch({
                    type: "ui/scroll",
                    pane: "chat",
                    offset: 0,
                });
            } else if (preserveChatView && options.autoTriggered && !options.preserveDomAnchor) {
                // Terminal panes store paused chat as a top offset. Prepending
                // must advance that offset by the rendered rows inserted above
                // it, preserving the same visible message. Browser panes use
                // measured DOM height because rich cards and wrapping do not
                // match terminal row metrics.
                const nextState = this.getState();
                const nextRenderedLines = this.getActiveChatRenderMetrics(nextState).totalLines;
                const addedLines = Math.max(0, nextRenderedLines - previousRenderedLines);
                if (addedLines > 0) {
                    this.dispatch({
                        type: "ui/scroll",
                        pane: "chat",
                        offset: previousScrollOffset + addedLines,
                    });
                }
            }
            const stateLabel = history.hasOlderEvents
                ? options.autoTriggered
                    ? `Loaded older history page from CMS (${history.loadedEventCount} events loaded)`
                    : `Loaded older history page (${history.loadedEventCount} events loaded)`
                : `Loaded full available history (${history.loadedEventCount} events)`;
            this.dispatch({
                type: "ui/status",
                text: stateLabel,
            });
            if (!history.hasOlderEvents) {
                this.disarmChatTopHistoryLoad();
            } else if (options.autoTriggered && preserveChatView) {
                this.armChatTopHistoryLoad();
            }
        })().finally(() => {
            this.sessionHistoryExpansionLoads.delete(sessionId);
        });

        this.sessionHistoryExpansionLoads.set(sessionId, loadPromise);
        return loadPromise;
    }

    async cancelActiveSession({ confirmed = false } = {}) {
        const state = this.getState();
        const selectedIds = Array.isArray(state.sessions.selectedIds) ? state.sessions.selectedIds : [];
        // In select mode, cancel the explicit selection, even when it contains
        // one row and focus has moved elsewhere.
        if (state.sessions.selectMode && selectedIds.length >= 1) {
            const { eligible, skippedCount } = this.getBulkSelectedSessionActions(state);
            if (eligible.length === 0) {
                this.dispatch({
                    type: "ui/status",
                    text: "No cancellable sessions in selection (system sessions and groups are skipped).",
                });
                return;
            }
            if (!confirmed) {
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Cancel Sessions",
                        message: `Cancel ${eligible.length} selected session${eligible.length === 1 ? "" : "s"}?${skippedCount > 0 ? ` (${skippedCount} selected row${skippedCount === 1 ? "" : "s"} will be skipped)` : ""}`,
                        confirmLabel: "Cancel Sessions",
                        action: "cancelSession",
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            let succeeded = 0;
            const failures = [];
            for (const session of eligible) {
                try {
                    await this.transport.cancelSession(session.sessionId);
                    succeeded += 1;
                } catch (error) {
                    failures.push(`${session.sessionId.slice(0, 8)}: ${error?.message || String(error)}`);
                }
            }
            this.dispatch({ type: "sessions/selectClear" });
            const summary = failures.length === 0
                ? `Cancelled ${succeeded} session${succeeded === 1 ? "" : "s"}`
                : `Cancelled ${succeeded}/${eligible.length}; ${failures.length} failed: ${failures.slice(0, 2).join(", ")}${failures.length > 2 ? "…" : ""}`;
            this.dispatch({ type: "ui/status", text: summary });
            await this.refreshSessions();
            return;
        }

        // UI-1: a highlighted Workflow row is acted on as a Workflow, never through its session.
        if (await this.workflowRowShortcut("cancel", { confirmed })) return;
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const activeSession = state.sessions.byId[sessionId];
        if (activeSession?.isGroup) {
            void confirmed;
            this.dispatch({ type: "ui/status", text: "Groups are containers; cancel sessions individually." });
            return;
        }
        if (activeSession?.isSystem) {
            if (typeof this.transport.restartSystemSession !== "function") {
                this.dispatch({ type: "ui/status", text: "System session restart is not supported by this transport" });
                return;
            }
            if (!confirmed) {
                const label = activeSession.title || activeSession.agentId || sessionId.slice(0, 8);
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Terminate & Restart System Session",
                        message: `Terminate system session "${label}" and start a fresh one?`,
                        confirmLabel: "Terminate & Restart",
                        action: "cancelSession",
                        sessionId,
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            await this.transport.restartSystemSession(activeSession.agentId || sessionId, {
                disposition: "terminate",
                reason: "Terminated by user for system-session restart",
            });
            this.dispatch({ type: "ui/status", text: `Restarted system session ${activeSession.agentId || sessionId.slice(0, 8)}` });
            await this.refreshSessions();
            return;
        }
        if (!confirmed) {
            const session = activeSession;
            const label = session?.title || sessionId.slice(0, 8);
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Cancel Session",
                    message: `Cancel session "${label}"? The session will stop processing.`,
                    confirmLabel: "Cancel Session",
                    action: "cancelSession",
                    sessionId,
                    previousFocus: state.ui.focusRegion,
                },
            });
            return;
        }
        await this.transport.cancelSession(sessionId);
        this.dispatch({ type: "ui/status", text: `Cancelled ${sessionId.slice(0, 8)}` });
        await this.refreshSessions();
    }

    /**
     * Regenerate the active session's context in place (epoch rebirth): archive
     * the transcript, distill it into a resume package, and rebuild the Copilot
     * session at the next turn boundary. NON-destructive — facts, artifacts,
     * children, sharing, schedule, and chat history are preserved; only the
     * LLM's working context is compacted and recreated. Enqueue-then-observe:
     * the outcome arrives asynchronously as session.regenerate_* / epoch events.
     */
    /**
     * Merge extra inputs (distilling instructions, distill mode) into the open
     * confirm modal. The portal's regenerate confirm renders a textarea + mode
     * select bound here; the host renders the same modal as a plain confirm and
     * simply submits the defaults — graceful degradation, no host-side wiring.
     */
    updateConfirmExtras(patch) {
        const modal = this.getState().ui.modal;
        if (!modal || modal.type !== "confirm") return;
        this.dispatch({
            type: "ui/modal",
            modal: { ...modal, extras: { ...(modal.extras || {}), ...(patch || {}) } },
        });
    }

    async regenerateActiveSession({
        confirmed = false,
        instructions = "",
        distillMode = "llm",
        distillerModel = "",
        distillerEffort = "",
        distillerContextTier = "",
    } = {}) {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        if (typeof this.transport.regenerateSession !== "function") {
            this.dispatch({ type: "ui/status", text: "Session regeneration is not supported by this deployment" });
            return;
        }
        const activeSession = state.sessions.byId[sessionId];
        if (activeSession?.isGroup) {
            this.dispatch({ type: "ui/status", text: "Groups are containers; regenerate sessions individually." });
            return;
        }
        if (activeSession?.isSystem) {
            this.dispatch({ type: "ui/status", text: "System sessions cannot be regenerated." });
            return;
        }
        if (activeSession?.serviceKind) {
            this.dispatch({ type: "ui/status", text: "Service sessions are runtime machinery and cannot be regenerated." });
            return;
        }
        if (activeSession?.sessionKind === "workflow") {
            this.dispatch({ type: "ui/status", text: "Workflow sessions run a workflow graph and have no conversation to regenerate." });
            return;
        }
        if (!confirmed) {
            const label = activeSession?.title || sessionId.slice(0, 8);
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Regenerate Session",
                    message: `Regenerate context for "${label}"? The transcript is archived and distilled, then the session rebuilds fresh from it at the next turn boundary. Facts, artifacts, sub-agents, sharing, schedule, and chat history are preserved. As an operator action this overrides the rate limits (cooldown / minimum age).`,
                    confirmLabel: "Regenerate",
                    action: "regenerateSession",
                    sessionId,
                    previousFocus: state.ui.focusRegion,
                    // Distillation inputs the portal's renderer binds via
                    // updateConfirmExtras; plain-confirm renderers submit these
                    // defaults untouched.
                    extras: {
                        instructions: "",
                        distillMode: "llm",
                        // Empty = deployment default (cluster default model,
                        // model's own default effort/tier). The distiller runs
                        // on machinery config, NOT the served session's model,
                        // so these are explicit choices rather than inherited.
                        distillerModel: "",
                        distillerEffort: "",
                        distillerContextTier: "",
                        distillerModelOptions: await this._loadDistillerModelOptions(),
                    },
                },
            });
            return;
        }
        try {
            // Operator action behind a confirm — force past the soft rate limits
            // (cooldown / min-age). Hard gates (system session, regen in flight)
            // still apply server-side.
            const trimmed = String(instructions || "").trim();
            await this.transport.regenerateSession(sessionId, {
                force: true,
                ...(trimmed ? { instructions: trimmed.slice(0, 4000) } : {}),
                ...(distillMode === "deterministic" ? { distillMode: "deterministic" } : {}),
                ...(distillerModel ? { distillerModel } : {}),
                ...(distillerEffort ? { distillerReasoningEffort: distillerEffort } : {}),
                ...(distillerContextTier ? { distillerContextTier } : {}),
            });
            this.dispatch({ type: "ui/status", text: `Regeneration requested for ${sessionId.slice(0, 8)} — rebuilding at the next boundary` });
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Regenerate failed: ${error?.message || String(error)}` });
            return;
        }
        await this.refreshSessions();
    }

    /**
     * Model choices for the regen distiller picker: qualified name plus the
     * efforts / context tiers each model actually supports, so the UI can
     * offer only valid combinations. Failure is non-fatal — the picker simply
     * falls back to "deployment default".
     */
    async _loadDistillerModelOptions() {
        if (typeof this.transport.listModels !== "function") return [];
        try {
            // The web transport's listModels() takes no arguments and returns a
            // FLAT model list, while the direct transport can return provider
            // groups. Reading only `group.models` flatMapped the flat shape to
            // nothing, so the portal offered "deployment default" and nothing
            // else — with the catch below hiding it. Accept both shapes.
            const raw = await this.transport.listModels({ groupByProvider: true });
            const top = Array.isArray(raw)
                ? raw
                : (Array.isArray(raw?.providers) ? raw.providers
                    : (Array.isArray(raw?.models) ? raw.models : []));
            const list = top.flatMap((entry) => (
                Array.isArray(entry?.models)
                    ? entry.models.map((m) => ({ ...m, providerId: m.providerId || entry.providerId }))
                    : [entry]
            ));
            return list.filter((model) => model && (model.qualifiedName || model.modelName)).map((model) => ({
                qualifiedName: model.qualifiedName || model.modelName,
                modelName: model.modelName || model.qualifiedName,
                providerId: model.providerId || "",
                supportedReasoningEfforts: Array.isArray(model.supportedReasoningEfforts)
                    ? model.supportedReasoningEfforts
                    : [],
                supportedContextTiers: Array.isArray(model.supportedContextTiers)
                    ? model.supportedContextTiers
                    : [],
            }));
        } catch (error) {
            // Previously swallowed silently, which is how an empty picker
            // looked like "no models configured" instead of a failed call.
            this.dispatch({ type: "ui/status", text: `Could not load distiller models: ${error?.message || String(error)}` });
            return [];
        }
    }

    // ─── Session turn control (Stop and Steer) ──────────────────────
    //
    // Each Stop or Steer action gets one request id, kept with its kind and
    // text until a definite answer (P14). A transport failure (no answer)
    // keeps the request as "unconfirmed": Retry resends the same id and never
    // falls back to a message. Only a definite no_turn / legacy_turn Steer
    // refusal sends the text as an ordinary message, with a new client
    // message id.

    _newTurnControlRequestId() {
        return randomUuid();
    }

    _turnControlEntry(sessionId) {
        return this.getState().turnControl?.bySessionId?.[sessionId] || {};
    }

    _setTurnControl(sessionId, patch) {
        this.dispatch({ type: "turnControl/session", sessionId, patch });
    }

    /**
     * Notices are kept per kind (steerNotice, stopNotice), so a Stop never
     * hides the Retry/Dismiss of an unconfirmed steer, or the reverse. They
     * never own steer text: text that could not go back into the composer
     * lives in the session's `kept` list (see _keepSteerText).
     */
    _showTurnControlNotice(sessionId, notice) {
        const stamped = { ...notice, at: Date.now() };
        const key = noticeKey(notice.kind);
        this._setTurnControl(sessionId, { [key]: stamped });
        // Informational notices clear themselves; a notice that needs an
        // action (Retry, a failed fallback, a pending Stop) stays.
        if (!["unconfirmed", "fallback_failed", "stop_pending"].includes(notice.reason)) {
            const timer = setTimeout(() => {
                if (this._turnControlEntry(sessionId)[key] === stamped) this._setTurnControl(sessionId, { [key]: null });
            }, TURN_CONTROL_NOTICE_MS);
            timer?.unref?.();
        }
    }

    /** Whether the session's loaded history already has the outcome of this control. */
    _stopOutcomeSeen(sessionId, controlSeq) {
        if (controlSeq == null || !Number.isFinite(Number(controlSeq))) return false;
        const events = this.getState().history.bySessionId.get(sessionId)?.events || [];
        return events.some((event) => event.eventType === "session.control_outcome" && Number(event.data?.seq) === Number(controlSeq));
    }

    _composerFreeFor(sessionId) {
        const state = this.getState();
        return state.sessions.activeSessionId === sessionId && !this.getPromptEditSessionMatch(sessionId);
    }

    /**
     * Steer text that will not be delivered is never lost. It goes back into
     * the composer when that is safe (the session is active, its composer is
     * empty and no outbox message is selected); otherwise it joins the
     * session's kept list, which only Restore or an explicit Discard empties.
     * `append` (an explicit Dismiss) also accepts a non-empty composer.
     */
    _keepSteerText(sessionId, text, { append = false } = {}) {
        if (!text) return;
        if (this._composerFreeFor(sessionId)) {
            const draft = String(this.getState().ui.prompt || "");
            if (!draft.trim()) {
                this.setPrompt(text, String(text).length);
                return;
            }
            if (append) {
                this._appendToComposer(text);
                return;
            }
        }
        const kept = [...(this._turnControlEntry(sessionId).kept || []),
            { id: this._newTurnControlRequestId(), text, at: Date.now() }];
        this._setTurnControl(sessionId, { kept });
    }

    /** Put the session's kept steer texts back into the composer, after any draft. */
    restoreTurnControlText(sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId) return false;
        const kept = this._turnControlEntry(sessionId).kept || [];
        if (kept.length === 0) return false;
        if (!this._composerFreeFor(sessionId)) {
            this.dispatch({ type: "ui/status", text: "Leave the selected pending message first (Esc), then restore the steer text" });
            return false;
        }
        for (const item of kept) this._appendToComposer(item.text);
        this._setTurnControl(sessionId, { kept: null });
        return true;
    }

    /** Discard the session's kept steer texts (a deliberate choice). */
    discardTurnControlText(sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId || !(this._turnControlEntry(sessionId).kept || []).length) return false;
        this._setTurnControl(sessionId, { kept: null });
        return true;
    }

    _appendToComposer(text) {
        const draft = String(this.getState().ui.prompt || "");
        const next = draft.trim() ? `${draft.replace(/\s+$/, "")}\n\n${text}` : text;
        this.setPrompt(next, next.length);
    }

    /**
     * Clear every unresolved Stop/Steer notice of the session.
     * Steer text is kept, never dropped.
     */
    giveUpTurnControl(sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId) return false;
        const entry = this._turnControlEntry(sessionId);
        const had = Boolean(entry.steerNotice || entry.stopNotice || entry.steer?.phase === "unconfirmed" || entry.stop?.phase === "unconfirmed");
        if (!had) return false;
        this.dismissTurnControlNotice(sessionId, "stop");
        this.dismissTurnControlNotice(sessionId, "steer");
        this.dispatch({ type: "ui/status", text: "Stop/Steer notices cleared" });
        return true;
    }

    dismissTurnControlNotice(sessionId = this.getState().sessions.activeSessionId, kind = "steer") {
        if (!sessionId) return;
        const entry = this._turnControlEntry(sessionId);
        // Dismissing gives that kind's unconfirmed request up. Its steer text
        // returns to the composer (after the draft) or to the kept list.
        if (kind === "stop") {
            this._setTurnControl(sessionId, { stopNotice: null, ...(entry.stop?.phase === "unconfirmed" ? { stop: null } : {}) });
            return;
        }
        const given = entry.steer?.phase === "unconfirmed" ? entry.steer.text : null;
        this._setTurnControl(sessionId, { steerNotice: null, ...(given !== null ? { steer: null } : {}) });
        if (given) this._keepSteerText(sessionId, given, { append: true });
    }

    /** Read the viewer's sessions.steering decision (catalog refresh and session load, at most every 30 s). */
    async refreshSteeringFeature({ force = false } = {}) {
        if (typeof this.transport.getMyFeatureFlags !== "function") return;
        const now = Date.now();
        if (!force && this._steeringFeatureReadAt && now - this._steeringFeatureReadAt < STEERING_FEATURE_REFRESH_MS) return;
        this._steeringFeatureReadAt = now;
        const serial = this._nextSteeringRead();
        try {
            const view = await this.transport.getMyFeatureFlags();
            // Reads overlap: only the newest answer applies.
            if (serial === this._steeringFeatureSerial) this._applySteeringFeatureView(view);
        } catch {
            // Unknown stays as it was; the server still checks every steer.
        }
    }

    /** Start a read of the steering decision; only the newest started read may apply its answer. */
    _nextSteeringRead() {
        this._steeringFeatureSerial = (this._steeringFeatureSerial || 0) + 1;
        return this._steeringFeatureSerial;
    }

    _applySteeringFeatureView(view) {
        if (!Array.isArray(view?.flags)) return;
        const flag = view.flags.find((candidate) => candidate?.featureKey === STEERING_FEATURE_KEY);
        // An always-on flag is effective by definition; alwaysOn also covers a row without effective.
        this.dispatch({ type: "turnControl/steering", enabled: flag?.effective === true || flag?.alwaysOn === true });
    }

    /**
     * Steer the active session's running turn with what the composer holds
     * (selectSteerAction): the typed text, a selected queued message, or,
     * with an empty box, every queued message. With an unconfirmed steer
     * pending, this retries it with the same request id.
     */
    async steerActiveSessionTurn() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const session = state.sessions.byId[sessionId];
        if (!session || session.isGroup) return;
        // A session in a workflow agent state's subtree takes no steer from a person (the server refuses it too).
        if (state.ui.workflowInputPolicies?.[sessionId]?.canSteer === false) {
            this.dispatch({ type: "ui/status", text: selectWorkflowInputNote(state, sessionId)
                || "This session runs a node of a Workflow. People cannot steer it." });
            return;
        }
        // Nor while that is being checked, or after the check failed (owner decision q18).
        if (selectWorkflowInputCheck(state, sessionId)) {
            this.dispatch({ type: "ui/status", text: WORKFLOW_INPUT_CHECKING_TEXT });
            return;
        }
        if (this.isPromptUploadInFlight(sessionId)) {
            this.dispatch({ type: "ui/status", text: "Wait for the attachment upload to finish before steering" });
            return;
        }
        if (typeof this.transport.steerSessionTurn !== "function") {
            this.dispatch({ type: "ui/status", text: "Steer is not supported by this transport" });
            return;
        }
        // One steer request at a time (a typed steer, a queued message, or the
        // queue), so the requests go in order.
        const entry = this._turnControlEntry(sessionId);
        if (selectSteerAction(state, sessionId).sending) {
            this.dispatch({ type: "ui/status", text: entry.steeringQueue
                ? "Steering your queued messages; wait for it to finish"
                : "A steer is being sent; wait for its answer" });
            return;
        }
        // A selected queued message: Steer sends it as a steer.
        const promptEdit = this.getPromptEditSessionMatch(sessionId);
        const selected = promptEdit && this.getSessionOutbox(sessionId).find((item) => item.id === promptEdit.itemId);
        if (selected?.phase === "queued") {
            await this.convertQueuedToSteer(sessionId, selected.id);
            return;
        }
        // A retry resends the request's own immutable text and never reads
        // or writes the composer, so it is safe with an outbox message
        // selected (a refusal keeps the text in the kept list then).
        if (entry.steer?.phase === "unconfirmed") {
            await this.retryTurnControl("steer", sessionId);
            return;
        }
        // While a pending or queued outbox message is selected, the composer
        // text belongs to that message: Steer must not take or resend it.
        if (this.getPromptEditSessionMatch(sessionId)) {
            this.dispatch({ type: "ui/status", text: "Steer is unavailable while a pending message is selected; press Esc for a new prompt" });
            return;
        }
        const action = selectSteerAction(state, sessionId);
        if (action.target === "none" && this.restoreTurnControlText(sessionId)) {
            this.dispatch({ type: "ui/status", text: "Refused steer text restored to the prompt" });
            return;
        }
        const view = selectTurnControlView(state, sessionId);
        if (!view.canSteer) {
            this.dispatch({
                type: "ui/status",
                text: !view.steeringEnabled
                    ? "Steering is not enabled for you"
                    : "No running turn accepts steering; send the text as a message instead",
            });
            return;
        }
        if (action.target === "queue") {
            if (action.blocked) this.dispatch({ type: "ui/status", text: action.blocked });
            else await this.steerQueuedMessages(sessionId, action.itemIds);
            return;
        }
        const promptAttachments = this.getPromptAttachments();
        const text = expandPromptAttachments(state.ui.prompt, promptAttachments);
        if (!text.trim()) {
            this.dispatch({ type: "ui/status", text: "Type the guidance to steer the running turn" });
            return;
        }
        const request = { requestId: this._newTurnControlRequestId(), kind: "steer", text, phase: "sending" };
        this._setTurnControl(sessionId, { steer: request, steerNotice: null });
        // The text and generic artifact refs move into the request. Staged
        // images cannot travel in a text-only Steer, so keep them for Send.
        this.setPrompt("", 0);
        this.setPromptAttachments(promptAttachments.filter((attachment) => attachment?.kind === "image"));
        if (promptAttachments.some((attachment) => attachment?.kind !== "image")) {
            this.setSessionStatus(sessionId, "");
        }
        await this._sendSteer(sessionId, request);
    }

    /**
     * Steer every queued message, oldest first, each as its own steer. A
     * refusal stops it there: that message says why; past the open-steer cap
     * (too_many) each message not sent says so too. All stay queued and run.
     */
    async steerQueuedMessages(sessionId, itemIds) {
        // One batch per session: a second Steer meanwhile does nothing, so the
        // requests go in order.
        if (this._turnControlEntry(sessionId).steeringQueue) return;
        this._setTurnControl(sessionId, { steeringQueue: true });
        const queued = (itemId) => this.getSessionOutbox(sessionId).find((item) => item.id === itemId)?.phase === "queued";
        try {
            for (const [index, itemId] of itemIds.entries()) {
                // Sent or cancelled meanwhile (a selected message, for one).
                if (!queued(itemId)) continue;
                const outcome = await this.convertQueuedToSteer(sessionId, itemId);
                if (outcome === "accepted") continue;
                if (outcome === "too_many") {
                    for (const rest of itemIds.slice(index + 1).filter(queued)) {
                        this._updateOutboxItem(sessionId, rest, { convertNotice: { reason: "too_many" } });
                    }
                }
                return;
            }
        } finally {
            this._setTurnControl(sessionId, { steeringQueue: null });
        }
    }

    /**
     * Send a durably queued message as a steer that replaces it. The message
     * waits ("↪ steering") until the model reads the steer (it leaves the
     * strip) and the orchestration drops it, or the steer misses (queued
     * again, with a notice). Nothing is re-sent: the queued message is its
     * own fallback, so its text runs exactly once. A request id is reused
     * only to retry a request that got no answer. Returns the outcome
     * ("accepted", a refusal reason, or "unavailable").
     */
    async convertQueuedToSteer(sessionId, itemId) {
        const item = this.getSessionOutbox(sessionId).find((candidate) => candidate.id === itemId);
        if (!item) return "unavailable";
        if (typeof this.transport.steerSessionTurn !== "function") {
            this.dispatch({ type: "ui/status", text: "Steer is not supported by this transport" });
            return "unavailable";
        }
        if (!canConvertQueuedItem(this.getState(), sessionId, item)) {
            this.dispatch({ type: "ui/status", text: item.phase === "queued"
                ? "Steer needs a running turn that accepts steering, and a message without images"
                : "Only a queued message can be steered" });
            return "unavailable";
        }
        if (this.getPromptEditSessionMatch(sessionId)?.itemId === itemId) {
            this.exitPendingPromptEdit({ restoreDraft: true });
        }
        const requestId = item.convert?.retry ? item.convert.requestId : this._newTurnControlRequestId();
        const replacesClientMessageId = Array.isArray(item.clientMessageIds) && item.clientMessageIds[0] ? item.clientMessageIds[0] : item.id;
        this._updateOutboxItem(sessionId, itemId, { phase: "steering", convert: { requestId }, convertNotice: null });
        this.dispatch({ type: "ui/status", text: "Steering the running turn with the queued message…" });
        let result;
        try {
            result = await this.transport.steerSessionTurn(sessionId, { text: item.text, requestId, replacesClientMessageId });
        } catch (error) {
            const reason = classifyTurnControlError(error);
            this._returnConvertToQueue(sessionId, itemId, { reason, detail: error?.message || String(error) },
                reason === "unconfirmed" ? { requestId, retry: true } : null);
            // The server may have recorded it: a steer and outcome already loaded settle the retry.
            if (reason === "unconfirmed") {
                const events = this.getState().history.bySessionId.get(sessionId)?.events || [];
                const steer = events.find((event) => event.eventType === "user.steer" && event.data?.requestId === requestId);
                if (steer) this._linkConvertSteer(sessionId, requestId, Number(steer.seq));
            }
            return reason;
        }
        const outcome = result?.outcome || "error";
        if (outcome !== "accepted") {
            if (outcome === "steering_disabled") this.dispatch({ type: "turnControl/steering", enabled: false });
            this._returnConvertToQueue(sessionId, itemId, { reason: outcome }, null);
            return outcome;
        }
        const steerSeq = Number(result.steerId);
        this._updateOutboxItem(sessionId, itemId, { convert: { requestId, steerSeq } });
        this.dispatch({ type: "ui/status", text: "Steer accepted; the queued message waits for it" });
        this._applyLoadedConvertLabels(sessionId, steerSeq);
        this.syncSessionEvents(sessionId).catch(() => {});
        return "accepted";
    }

    /**
     * A converted message's steer got its outcome. Anything but delivered
     * queues the message again; for a request that got no answer it ends the
     * retry, so the next Steer is a new request.
     */
    _applyConvertOutcome(sessionId, steerSeq, outcome) {
        if (!Number.isFinite(steerSeq) || outcome === "delivered") return;
        const item = this.getSessionOutbox(sessionId).find((candidate) => candidate.convert?.steerSeq === steerSeq);
        // Read by the model, then not delivered: the turn was stopped and
        // discarded (D10), not ended before the read.
        const notice = { reason: item?.convert?.confirmed ? "stopped_after_read" : "not_delivered" };
        if (item?.phase === "steering") this._returnConvertToQueue(sessionId, item.id, notice, null);
        else if (item?.phase === "queued") this._updateOutboxItem(sessionId, item.id, { convert: null, convertNotice: notice });
    }

    /** The recorded steer of a conversion that got no answer: learn its position, and a loaded outcome. */
    _linkConvertSteer(sessionId, requestId, steerSeq) {
        const item = this.getSessionOutbox(sessionId).find((candidate) => candidate.convert?.requestId === requestId && candidate.convert.steerSeq == null);
        if (!item || !Number.isFinite(steerSeq)) return;
        this._updateOutboxItem(sessionId, item.id, { convert: { ...item.convert, steerSeq } });
        this._applyLoadedConvertLabels(sessionId, steerSeq);
    }

    /** A confirmation or an outcome of a conversion's steer that is already loaded (a repeated answer, a race). */
    _applyLoadedConvertLabels(sessionId, steerSeq) {
        const events = this.getState().history.bySessionId.get(sessionId)?.events || [];
        if (events.some((event) => event.eventType === "session.steer_confirmed" && Number(event.data?.seq) === steerSeq)) {
            this._applyConvertConfirmed(sessionId, steerSeq);
        }
        const outcome = events.find((event) => event.eventType === "session.control_outcome" && Number(event.data?.seq) === steerSeq);
        if (outcome) this._applyConvertOutcome(sessionId, steerSeq, outcome.data?.outcome);
    }

    /** The model read a converted message's steer: it leaves the strip (selectors) until the message is dropped. */
    _applyConvertConfirmed(sessionId, steerSeq) {
        const item = this.getSessionOutbox(sessionId).find((candidate) => candidate.phase === "steering" && candidate.convert?.steerSeq === steerSeq);
        if (item && !item.convert.confirmed) this._updateOutboxItem(sessionId, item.id, { convert: { ...item.convert, confirmed: true } });
    }

    _returnConvertToQueue(sessionId, itemId, notice, convert) {
        const item = this.getSessionOutbox(sessionId).find((candidate) => candidate.id === itemId);
        if (item?.phase !== "steering") return;
        this._updateOutboxItem(sessionId, itemId, { phase: "queued", convert: convert || null, convertNotice: notice });
        this.dispatch({ type: "ui/status", text: formatConvertNotice(notice) });
    }

    _updateOutboxItem(sessionId, itemId, patch) {
        this.setSessionOutboxItems(sessionId, this.getSessionOutbox(sessionId).map((item) => (
            item.id === itemId ? { ...item, ...patch } : item
        )));
    }

    async _sendSteer(sessionId, request) {
        this.dispatch({ type: "ui/status", text: "Steering the running turn…" });
        let result;
        try {
            result = await this.transport.steerSessionTurn(sessionId, { text: request.text, requestId: request.requestId });
        } catch (error) {
            const reason = classifyTurnControlError(error);
            if (reason === "unconfirmed") {
                this._setTurnControl(sessionId, { steer: { ...request, phase: "unconfirmed" } });
                this._showTurnControlNotice(sessionId, { kind: "steer", reason, requestId: request.requestId });
                this.dispatch({ type: "ui/status", text: `Steer unconfirmed: ${error?.message || error}. Retry sends it again with the same request.` });
                return;
            }
            this._setTurnControl(sessionId, { steer: null });
            this._keepSteerText(sessionId, request.text);
            this._showTurnControlNotice(sessionId, { kind: "steer", reason, detail: error?.message || String(error) });
            this.dispatch({ type: "ui/status", text: `Steer refused: ${error?.message || error}` });
            return;
        }
        const outcome = result?.outcome || "error";
        this._setTurnControl(sessionId, { steer: null });
        if (outcome === "accepted") {
            this._setTurnControl(sessionId, { steerNotice: null });
            this.dispatch({ type: "ui/status", text: result?.repeat ? "Steer already accepted" : "Steer accepted" });
            this.syncSessionEvents(sessionId).catch(() => {});
            return;
        }
        if (outcome === "no_turn" || outcome === "legacy_turn") {
            // A definite refusal: the text goes out as an ordinary message
            // with a new client message id. The refused request id is done.
            // The refusal shows until that message's own send is answered.
            this._showTurnControlNotice(sessionId, { kind: "steer", reason: outcome });
            const sent = await this._sendFallbackMessage(sessionId, request.text);
            if (sent.ok) {
                this._showTurnControlNotice(sessionId, { kind: "steer", reason: "fallback_sent", refusal: outcome, clientMessageId: sent.clientMessageId });
                this.dispatch({ type: "ui/status", text: "No turn accepts steering; sent as a message" });
            } else {
                this._showTurnControlNotice(sessionId, {
                    kind: "steer", reason: "fallback_failed", refusal: outcome, clientMessageId: sent.clientMessageId,
                    detail: sent.error?.message || String(sent.error || "not sent"),
                });
            }
            return;
        }
        if (outcome === "steering_disabled") this.dispatch({ type: "turnControl/steering", enabled: false });
        this._keepSteerText(sessionId, request.text);
        this._showTurnControlNotice(sessionId, {
            kind: "steer", reason: TURN_CONTROL_NOTICE_REASONS.has(outcome) ? outcome : "error",
        });
        this.dispatch({ type: "ui/status", text: `Steer refused: ${TURN_CONTROL_REFUSAL_TEXT[outcome] || outcome}` });
    }

    /**
     * Send refused steer text through the outbox as an ordinary message and
     * report this message's own answer. The outbox sends one envelope at a
     * time: an earlier envelope in flight is awaited first, and the fallback
     * counts as sent only when its own envelope is queued or acknowledged.
     */
    async _sendFallbackMessage(sessionId, text) {
        const item = this.queuePromptInOutbox(sessionId, text);
        const clientMessageId = item.id;
        const find = () => this.getSessionOutbox(sessionId)
            .find((entry) => entry.id === clientMessageId || entry.clientMessageIds?.includes(clientMessageId));
        const acknowledged = () => (this.getState().history.bySessionId.get(sessionId)?.events || [])
            .some((event) => event?.eventType === "user.message" && event.data?.clientMessageIds?.includes(clientMessageId));
        // Each pass either awaits an envelope in flight or dispatches one;
        // the bound only guards a pass that makes no progress at all.
        for (let pass = 0; pass < FALLBACK_DISPATCH_PASS_LIMIT; pass += 1) {
            const inFlight = this.outboxFlushPromises.get(sessionId);
            if (inFlight) await inFlight.catch(() => {});
            let threw = null;
            try {
                await this.dispatchPendingOutbox(sessionId);
            } catch (error) {
                threw = error;
            }
            const current = find();
            // Success needs positive evidence for this id: its envelope was
            // enqueued, or the durable message carrying it arrived.
            if (current?.phase === "queued" || acknowledged()) return { ok: true, clientMessageId };
            // Gone without either: removed locally (cancelled) before a send.
            if (!current) return { ok: false, clientMessageId, error: new Error("the message was cancelled before it was sent") };
            if (current.phase === "rejected" || current.phase === "undelivered" || current.phase === "cancelling") {
                return {
                    ok: false,
                    clientMessageId,
                    error: threw || (current.phase === "undelivered" ? new Error(formatFifoOverflowItemNotice(current.overflowNotice)) : null),
                };
            }
            // A failed send (its own, or an earlier envelope the outbox must
            // send first) leaves this message unsent for now.
            if (threw) return { ok: false, clientMessageId, error: threw };
        }
        return { ok: false, clientMessageId, error: new Error("the message was not sent") };
    }

    /** Resend an unconfirmed Stop or Steer with its original request id. */
    async retryTurnControl(kind, sessionId = this.getState().sessions.activeSessionId) {
        if (!sessionId || (kind !== "steer" && kind !== "stop")) return;
        const request = this._turnControlEntry(sessionId)[kind];
        if (!request || request.phase !== "unconfirmed") return;
        // A steer sent before the session's refusal of people's input was known is not sent again (design 03; Stop is a
        // lifecycle control and stays).
        const inputNote = kind === "steer" ? selectWorkflowInputNote(this.getState(), sessionId) : null;
        if (inputNote) {
            this.dispatch({ type: "ui/status", text: inputNote });
            return;
        }
        // One steer request at a time (steerActiveSessionTurn).
        if (kind === "steer" && selectSteerAction(this.getState(), sessionId).sending) {
            this.dispatch({ type: "ui/status", text: "A steer is being sent; wait for its answer" });
            return;
        }
        const sending = { ...request, phase: "sending" };
        this._setTurnControl(sessionId, { [kind]: sending, [noticeKey(kind)]: null });
        if (kind === "steer") await this._sendSteer(sessionId, sending);
        else await this._sendStop(sessionId, sending);
    }

    /**
     * Stop the active session's running turn without touching session
     * lifecycle. Applies to user AND system sessions; only group/container
     * rows are rejected. No confirmation modal — the action is non-destructive
     * (the session returns to idle and accepts the next prompt).
     */
    async stopActiveSessionTurn() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const session = state.sessions.byId[sessionId];
        if (!session || session.isGroup) {
            this.dispatch({ type: "ui/status", text: "Select a session to stop its turn." });
            return;
        }
        if (typeof this.transport.stopSessionTurn !== "function") {
            this.dispatch({ type: "ui/status", text: "Stop turn is not supported by this transport" });
            return;
        }
        const entry = this._turnControlEntry(sessionId);
        if (entry.stop?.phase === "sending") return;
        // An unconfirmed Stop is resent with its own request id, so it is
        // recorded at most once.
        const request = entry.stop?.phase === "unconfirmed"
            ? { ...entry.stop, phase: "sending" }
            : { requestId: this._newTurnControlRequestId(), kind: "stop", phase: "sending" };
        this._setTurnControl(sessionId, { stop: request, stopNotice: null });
        await this._sendStop(sessionId, request);
    }

    async _sendStop(sessionId, request) {
        this.dispatch({ type: "ui/status", text: `Stopping turn for ${sessionId.slice(0, 8)}…` });
        let result;
        try {
            result = await this.transport.stopSessionTurn(sessionId, { reason: "Stopped by user", requestId: request.requestId });
        } catch (error) {
            const reason = classifyTurnControlError(error);
            if (reason === "unconfirmed") {
                this._setTurnControl(sessionId, { stop: { ...request, phase: "unconfirmed" } });
                this._showTurnControlNotice(sessionId, { kind: "stop", reason, requestId: request.requestId });
            } else {
                this._setTurnControl(sessionId, { stop: null });
                this._showTurnControlNotice(sessionId, { kind: "stop", reason, detail: error?.message || String(error) });
            }
            this.dispatch({ type: "ui/status", text: `Stop turn failed: ${error?.message || error}` });
            return;
        }
        this._setTurnControl(sessionId, { stop: null });
        const outcome = result?.outcome || "stopped";
        if (outcome === "no_active_turn") {
            const refusal = TURN_CONTROL_NOTICE_REASONS.has(result?.detail) ? result.detail : "no_active_turn";
            this._showTurnControlNotice(sessionId, { kind: "stop", reason: refusal });
            this.dispatch({ type: "ui/status", text: "No active turn to stop" });
        } else if (outcome === "timeout" && this._stopOutcomeSeen(sessionId, result?.controlSeq)) {
            // The outcome arrived before this answer: the transcript already shows it.
            this.dispatch({ type: "ui/status", text: `Stop finished for ${sessionId.slice(0, 8)}` });
        } else if (outcome === "timeout") {
            // An accepted Stop without an outcome yet stays pending until its
            // session.control_outcome arrives (reconcileOutboxAgainstEvent clears it).
            const pendingAccepted = Number.isFinite(Number(result?.controlSeq)) && result?.controlSeq != null;
            this._showTurnControlNotice(sessionId, {
                kind: "stop", reason: pendingAccepted ? "stop_pending" : "timeout",
                ...(pendingAccepted ? { controlSeq: Number(result.controlSeq) } : {}),
            });
            this.dispatch({ type: "ui/status", text: pendingAccepted
                ? "Stop accepted; waiting for the turn to stop"
                : "Stop requested — waiting for the turn to unwind" });
        } else if (outcome === "too_late") {
            this.dispatch({ type: "ui/status", text: "Too late to stop: the turn had already finished" });
        } else {
            this.dispatch({ type: "ui/status", text: `Stopped turn for ${sessionId.slice(0, 8)}` });
        }
        await this.refreshSessions();
        await this.refreshActiveSessionDetail?.().catch?.(() => {});
    }

    togglePinActiveSession() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const session = state.sessions.byId[sessionId];
        if (!session) return;
        if (session.isSystem) {
            this.dispatch({ type: "ui/status", text: "System sessions cannot be pinned." });
            return;
        }
        if (!session.isGroup && (session.parentSessionId || session.groupId)) {
            this.dispatch({ type: "ui/status", text: "Sessions inside groups or parents cannot be pinned." });
            return;
        }
        const isPinned = Array.isArray(state.sessions.pinnedIds) && state.sessions.pinnedIds.includes(sessionId);
        this.dispatch({ type: "sessions/pinToggle", sessionId });
        this.dispatch({
            type: "ui/status",
            text: isPinned
                ? `Unpinned ${sessionId.slice(0, 8)}`
                : `Pinned ${sessionId.slice(0, 8)}`,
        });
    }

    toggleSessionSelectMode() {
        const state = this.getState();
        const enabled = !state.sessions.selectMode;
        this.dispatch({ type: "sessions/selectMode", enabled });
        if (enabled) {
            // Seed the selection with the active session so V immediately
            // gives the user a non-empty selection to act on.
            const activeId = state.sessions.activeSessionId;
            if (activeId && state.sessions.byId[activeId]) {
                this.dispatch({ type: "sessions/selectToggle", sessionId: activeId });
            }
            this.dispatch({ type: "ui/status", text: "Select mode: space toggles, Ctrl+G moves, c cancels, V/esc exits" });
        } else {
            this.dispatch({ type: "ui/status", text: "Select mode off" });
        }
    }

    toggleActiveSessionSelection() {
        const state = this.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        if (!state.sessions.selectMode) {
            this.dispatch({ type: "sessions/selectMode", enabled: true });
        }
        this.dispatch({ type: "sessions/selectToggle", sessionId });
    }

    setSessionSelection(sessionIds, preferredSessionId = null) {
        const ids = Array.isArray(sessionIds) ? sessionIds : [];
        this.dispatch({ type: "sessions/selectSet", sessionIds: ids, preferredSessionId });
    }

    clearSessionSelection() {
        this.dispatch({ type: "sessions/selectClear" });
    }

    async completeActiveSession(reason = "Completed by user", { confirmed = false } = {}) {
        const state = this.getState();
        const selectedIds = Array.isArray(state.sessions.selectedIds) ? state.sessions.selectedIds : [];
        if (state.sessions.selectMode && selectedIds.length >= 1) {
            const { eligible, skippedCount } = this.getBulkSelectedSessionActions(state);
            if (eligible.length === 0) {
                this.dispatch({ type: "ui/status", text: "No completable sessions in selection (system sessions and groups are skipped)." });
                return;
            }
            if (!confirmed) {
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Complete Sessions",
                        message: `Complete ${eligible.length} selected session${eligible.length === 1 ? "" : "s"}? This will cascade to their sub-agents.${skippedCount > 0 ? ` (${skippedCount} selected row${skippedCount === 1 ? "" : "s"} will be skipped)` : ""}`,
                        confirmLabel: "Complete Sessions",
                        action: "completeSession",
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            let succeeded = 0;
            const failures = [];
            for (const session of eligible) {
                try {
                    await this.transport.completeSession(session.sessionId, reason);
                    succeeded += 1;
                } catch (error) {
                    failures.push(`${session.sessionId.slice(0, 8)}: ${error?.message || String(error)}`);
                }
            }
            this.dispatch({ type: "sessions/selectClear" });
            const summary = failures.length === 0
                ? `Completed ${succeeded} session${succeeded === 1 ? "" : "s"}`
                : `Completed ${succeeded}/${eligible.length}; ${failures.length} failed: ${failures.slice(0, 2).join(", ")}${failures.length > 2 ? "…" : ""}`;
            this.dispatch({ type: "ui/status", text: summary });
            await this.refreshSessions();
            return;
        }
        // UI-1: a highlighted Workflow row is acted on as a Workflow, never through its session.
        if (await this.workflowRowShortcut("done", { confirmed })) return;
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) return;
        const activeSession = this.getState().sessions.byId[sessionId];
        if (activeSession?.isGroup) {
            void reason;
            void confirmed;
            this.dispatch({ type: "ui/status", text: "Groups are containers; complete sessions individually." });
            return;
        }
        if (activeSession?.isSystem) {
            if (typeof this.transport.restartSystemSession !== "function") {
                this.dispatch({ type: "ui/status", text: "System session restart is not supported by this transport" });
                return;
            }
            if (!confirmed) {
                const label = activeSession.title || activeSession.agentId || sessionId.slice(0, 8);
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Complete & Restart System Session",
                        message: `Mark system session "${label}" complete and start a fresh one?`,
                        confirmLabel: "Complete & Restart",
                        action: "completeSession",
                        sessionId,
                        previousFocus: this.getState().ui.focusRegion,
                    },
                });
                return;
            }
            await this.transport.restartSystemSession(activeSession.agentId || sessionId, {
                disposition: "complete",
                reason,
            });
            this.dispatch({ type: "ui/status", text: `Restarted system session ${activeSession.agentId || sessionId.slice(0, 8)}` });
            await this.refreshSessions();
            return;
        }

        if (typeof this.transport.completeSession !== "function") {
            this.dispatch({ type: "ui/status", text: "Session completion is not supported by this transport" });
            return;
        }
        if (activeSession?.status === "completed" && !activeSession?.cronActive && !activeSession?.cronInterval) {
            this.dispatch({ type: "ui/status", text: `${sessionId.slice(0, 8)} is already completed` });
            return;
        }

        if (!confirmed) {
            const label = activeSession?.title || sessionId.slice(0, 8);
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Complete Session",
                    message: `Complete session "${label}"? This will cascade to all sub-agents.`,
                    confirmLabel: "Complete",
                    action: "completeSession",
                    sessionId,
                    previousFocus: this.getState().ui.focusRegion,
                },
            });
            return;
        }

        this.dispatch({
            type: "ui/status",
            text: `Completing ${sessionId.slice(0, 8)} (cascading to sub-agents)...`,
        });

        try {
            await this.transport.completeSession(sessionId, reason);
            await this.refreshSessions();
            this.scheduleSessionDetailSync(sessionId, 100);
            this.scheduleSessionsRefresh(900);
        } catch (error) {
            await this.loadSession(sessionId).catch(() => {});
            this.dispatch({
                type: "ui/status",
                text: `Failed to send /done: ${error?.message || String(error)}`,
            });
        }
    }

    async deleteActiveSession({ confirmed = false } = {}) {
        const state = this.getState();
        const selectedIds = Array.isArray(state.sessions.selectedIds) ? state.sessions.selectedIds : [];
        if (state.sessions.selectMode && selectedIds.length >= 1) {
            const { eligible, skippedCount } = this.getBulkSelectedSessionActions(state);
            if (eligible.length === 0) {
                this.dispatch({ type: "ui/status", text: "No deletable sessions in selection (system sessions and groups are skipped)." });
                return;
            }
            if (!confirmed) {
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Hard Delete Sessions",
                        message: `Hard delete ${eligible.length} selected session${eligible.length === 1 ? "" : "s"}? This action cannot be undone.${skippedCount > 0 ? ` (${skippedCount} selected row${skippedCount === 1 ? "" : "s"} will be skipped)` : ""}`,
                        confirmLabel: "Hard Delete Sessions",
                        action: "deleteSession",
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            let succeeded = 0;
            const failures = [];
            for (const session of eligible) {
                try {
                    await this.transport.deleteSession(session.sessionId);
                    this.handleSessionGone(session.sessionId);
                    succeeded += 1;
                } catch (error) {
                    failures.push(`${session.sessionId.slice(0, 8)}: ${error?.message || String(error)}`);
                }
            }
            this.dispatch({ type: "sessions/selectClear" });
            const summary = failures.length === 0
                ? `Deleted ${succeeded} session${succeeded === 1 ? "" : "s"}`
                : `Deleted ${succeeded}/${eligible.length}; ${failures.length} failed: ${failures.slice(0, 2).join(", ")}${failures.length > 2 ? "…" : ""}`;
            this.dispatch({ type: "ui/status", text: summary });
            await this.refreshSessions();
            return;
        }
        // UI-1: a highlighted Workflow row is acted on as a Workflow, never through its session.
        if (await this.workflowRowShortcut("delete", { confirmed })) return;
        const sessionId = state.sessions.activeSessionId;
        if (!sessionId) return;
        const activeSession = state.sessions.byId[sessionId];
        if (activeSession?.isGroup) {
            const groupId = activeSession.groupId || sessionGroupIdFromRowId(sessionId);
            if (!groupId || typeof this.transport.deleteSessionGroup !== "function") {
                this.dispatch({ type: "ui/status", text: "Group deletion is not supported by this transport" });
                return;
            }
            if (Number(activeSession.memberCount || 0) > 0) {
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Group Not Empty",
                        message: `Group "${activeSession.title || groupId}" is not empty. Move all sessions out of the group before deleting it.`,
                        confirmLabel: "OK",
                        action: "alert",
                        alert: true,
                        previousFocus: state.ui.focusRegion,
                    },
                });
                this.dispatch({ type: "ui/status", text: "Move all sessions out of the group before deleting it." });
                return;
            }
            if (!confirmed) {
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Delete Group",
                        message: `Delete empty group "${activeSession.title || groupId}"? This action cannot be undone.`,
                        confirmLabel: "Delete Group",
                        action: "deleteSession",
                        sessionId,
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            await this.transport.deleteSessionGroup(groupId);
            this.dispatch({ type: "ui/status", text: `Deleted group ${activeSession.title || groupId}` });
            await this.refreshSessions();
            return;
        }
        if (activeSession?.isSystem) {
            if (typeof this.transport.restartSystemSession !== "function") {
                this.dispatch({ type: "ui/status", text: "System session restart is not supported by this transport" });
                return;
            }
            if (!confirmed) {
                const label = activeSession.title || activeSession.agentId || sessionId.slice(0, 8);
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Hard Delete & Restart System Session",
                        message: `Hard delete system session "${label}" and start a fresh one? This removes the current orchestration immediately.`,
                        confirmLabel: "Hard Delete & Restart",
                        action: "deleteSession",
                        sessionId,
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            try {
                await this.transport.restartSystemSession(activeSession.agentId || sessionId, {
                    disposition: "hard_delete",
                    reason: "Hard-deleted by user for system-session restart",
                });
            } catch (error) {
                // NOT_FOUND: the agent is not loaded any more, so the session
                // cannot restart. Offer to remove the orphaned session instead.
                if (error?.code !== "NOT_FOUND") throw error;
                const label = activeSession.title || activeSession.agentId || sessionId.slice(0, 8);
                this.dispatch({
                    type: "ui/modal",
                    modal: {
                        type: "confirm",
                        title: "Remove Orphaned System Session",
                        message: `System session "${label}" cannot restart: its agent is not loaded any more. Remove the session? This action cannot be undone.`,
                        confirmLabel: "Remove",
                        action: "removeSystemSession",
                        sessionId,
                        previousFocus: state.ui.focusRegion,
                    },
                });
                return;
            }
            this.dispatch({ type: "ui/status", text: `Restarted system session ${activeSession.agentId || sessionId.slice(0, 8)}` });
            await this.refreshSessions();
            return;
        }
        if (!confirmed) {
            const session = activeSession;
            const label = session?.title || sessionId.slice(0, 8);
            const sandboxInfo = selectSessionToolsSandbox(state, sessionId);
            const sandboxNote = sandboxInfo?.deleteImpactNote ? ` ${sandboxInfo.deleteImpactNote}` : "";
            this.dispatch({
                type: "ui/modal",
                modal: {
                    type: "confirm",
                    title: "Delete Session",
                    message: `Delete session "${label}"?${sandboxNote} This action cannot be undone.`,
                    confirmLabel: "Delete",
                    action: "deleteSession",
                    sessionId,
                    previousFocus: state.ui.focusRegion,
                },
            });
            return;
        }
        await this.transport.deleteSession(sessionId);
        this.handleSessionGone(sessionId);
        this.dispatch({ type: "ui/status", text: `Deleted ${sessionId.slice(0, 8)}` });
        await this.refreshSessions();
    }

    /**
     * Remove a system session whose agent is not loaded any more, and start
     * nothing in its place. The server refuses while a live worker still
     * loads the agent; that refusal is shown as the status.
     */
    async removeOrphanedSystemSession(sessionId) {
        if (!sessionId) return;
        try {
            await this.transport.restartSystemSession(sessionId, {
                disposition: "hard_delete",
                startReplacement: false,
                reason: "Removed by user: the system agent is not loaded any more",
            });
        } catch (error) {
            this.dispatch({ type: "ui/status", text: `Remove system session failed: ${error?.message || String(error)}` });
            return;
        }
        this.handleSessionGone(sessionId);
        this.dispatch({ type: "ui/status", text: `Removed system session ${sessionId.slice(0, 8)}` });
        await this.refreshSessions();
    }

    async handleCommand(command) {
        // Plan 3 (R4, R11): a row command while the keyboard is on a Terminated row would otherwise act on the active
        // session behind it. A Terminated row is never renamed, pinned, shared, moved, selected, ended or deleted.
        if (TERMINATED_ROW_REFUSED_COMMANDS.has(command) && this.selectedTerminatedRow()) {
            this.dispatch({ type: "ui/status", text: TERMINATED_ROW_COMMAND_NOTE });
            return;
        }
        switch (command) {
            case UI_COMMANDS.REFRESH:
                await this.refreshSessions();
                return;
            case UI_COMMANDS.NEW_SESSION:
                await this.openNewSessionFlow();
                return;
            case UI_COMMANDS.OPEN_MODEL_PICKER:
                await this.openModelPicker();
                return;
            case UI_COMMANDS.OPEN_SWITCH_MODEL_PICKER:
                await this.openSwitchModelPicker();
                return;
            case UI_COMMANDS.OPEN_THEME_PICKER:
                this.openThemePicker();
                return;
            case UI_COMMANDS.OPEN_RENAME_SESSION:
                this.openRenameSessionModal();
                return;
            case UI_COMMANDS.CYCLE_SESSION_VISIBILITY:
                await this.cycleSessionVisibility();
                return;
            case UI_COMMANDS.OPEN_SHARE_SESSION:
                await this.openShareSessionModal();
                return;
            case UI_COMMANDS.OPEN_SESSION_FILTER:
                this.openSessionOwnerFilter();
                return;
            case UI_COMMANDS.OPEN_TERMINATE_PICKER:
                await this.openTerminatePickerModal();
                return;
            case UI_COMMANDS.OPEN_MOVE_TO_GROUP:
                await this.openMoveToGroupModal();
                return;
            case UI_COMMANDS.CREATE_SESSION_GROUP:
                await this.openMoveToGroupModal();
                return;
            case UI_COMMANDS.OPEN_ARTIFACT_UPLOAD:
                this.openArtifactUploadModal();
                return;
            case UI_COMMANDS.CLOSE_MODAL:
                this.closeModal();
                return;
            case UI_COMMANDS.MODAL_PREV:
                this.moveModalSelection(-1);
                return;
            case UI_COMMANDS.MODAL_NEXT:
                this.moveModalSelection(1);
                return;
            case UI_COMMANDS.MODAL_PANE_PREV:
                this.moveModalPane(-1);
                return;
            case UI_COMMANDS.MODAL_PANE_NEXT:
                this.moveModalPane(1);
                return;
            case UI_COMMANDS.MODAL_CONFIRM:
                await this.confirmModal();
                return;
            case UI_COMMANDS.SEND_PROMPT:
                await this.sendPrompt();
                return;
            case UI_COMMANDS.FOCUS_NEXT:
                this.focusNext();
                return;
            case UI_COMMANDS.FOCUS_PREV:
                this.focusPrev();
                return;
            case UI_COMMANDS.FOCUS_LEFT:
                this.focusLeft();
                return;
            case UI_COMMANDS.FOCUS_RIGHT:
                this.focusRight();
                return;
            case UI_COMMANDS.FOCUS_PROMPT:
                this.setFocus(FOCUS_REGIONS.PROMPT);
                return;
            case UI_COMMANDS.FOCUS_SESSIONS:
                this.setFocus(FOCUS_REGIONS.SESSIONS);
                return;
            case UI_COMMANDS.MOVE_SESSION_UP:
                await this.moveSession(-1);
                return;
            case UI_COMMANDS.MOVE_SESSION_DOWN:
                await this.moveSession(1);
                return;
            case UI_COMMANDS.EXPAND_SESSION:
                this.expandActiveSession();
                return;
            case UI_COMMANDS.COLLAPSE_SESSION:
                this.collapseActiveSession();
                return;
            case UI_COMMANDS.NEXT_INSPECTOR_TAB:
                this.nextInspectorTab();
                return;
            case UI_COMMANDS.PREV_INSPECTOR_TAB:
                this.prevInspectorTab();
                return;
            case UI_COMMANDS.CYCLE_INSPECTOR_TAB:
                this.cycleInspectorTab();
                return;
            case UI_COMMANDS.GROW_LEFT_PANE:
                this.adjustPaneSplit(8);
                return;
            case UI_COMMANDS.GROW_RIGHT_PANE:
                this.adjustPaneSplit(-8);
                return;
            case UI_COMMANDS.GROW_SESSION_PANE:
                this.adjustSessionPaneSplit(2);
                return;
            case UI_COMMANDS.SHRINK_SESSION_PANE:
                this.adjustSessionPaneSplit(-2);
                return;
            case UI_COMMANDS.GROW_FOCUSED_PANE:
                this.resizeFocusedPane(2);
                return;
            case UI_COMMANDS.SHRINK_FOCUSED_PANE:
                this.resizeFocusedPane(-2);
                return;
            case UI_COMMANDS.OPEN_ARTIFACT_PICKER:
                await this.openArtifactPicker();
                return;
            case UI_COMMANDS.OPEN_HELP:
                this.openHelpModal();
                return;
            case UI_COMMANDS.SEQUENCE_SELECT_PREV:
                this.moveSequenceSelection(-1);
                return;
            case UI_COMMANDS.SEQUENCE_SELECT_NEXT:
                this.moveSequenceSelection(1);
                return;
            case UI_COMMANDS.TOGGLE_SEQUENCE_TURN:
                this.toggleSequenceTurnExpanded();
                return;
            case UI_COMMANDS.TOGGLE_LOG_TAIL:
                this.toggleLogTail();
                return;
            case UI_COMMANDS.TOGGLE_STATS_VIEW:
                this.toggleStatsView();
                return;
            case UI_COMMANDS.OPEN_LOG_FILTER:
                this.openLogFilter();
                return;
            case UI_COMMANDS.OPEN_FILES_FILTER:
                this.openFilesFilter();
                return;
            case UI_COMMANDS.MOVE_FILE_UP:
                await this.moveFileSelection(-1);
                return;
            case UI_COMMANDS.MOVE_FILE_DOWN:
                await this.moveFileSelection(1);
                return;
            case UI_COMMANDS.DOWNLOAD_SELECTED_FILE:
                await this.downloadSelectedArtifact();
                return;
            case UI_COMMANDS.DELETE_SELECTED_FILE:
                await this.deleteSelectedArtifact();
                return;
            case UI_COMMANDS.OPEN_SELECTED_FILE:
                await this.openSelectedFileInDefaultApp();
                return;
            case UI_COMMANDS.TOGGLE_FILE_PREVIEW_FULLSCREEN:
                this.toggleFilePreviewFullscreen();
                return;
            case UI_COMMANDS.TOGGLE_PANE_FULLSCREEN:
                this.toggleFocusedPaneFullscreen();
                return;
            case UI_COMMANDS.SCROLL_UP:
                this.scrollCurrentPane(1);
                return;
            case UI_COMMANDS.SCROLL_DOWN:
                this.scrollCurrentPane(-1);
                return;
            case UI_COMMANDS.PAGE_UP:
                if (this.getState().ui.focusRegion === FOCUS_REGIONS.SESSIONS) {
                    await this.moveSessionPage(-1);
                    return;
                }
                // Focused on the artifact LIST: page the selection, not a
                // scroll offset — the list is the thing being driven there.
                if (this.focusIsArtifactList()) {
                    await this.moveFileSelection(-10);
                    return;
                }
                this.scrollCurrentPane(10);
                return;
            case UI_COMMANDS.PAGE_DOWN:
                if (this.getState().ui.focusRegion === FOCUS_REGIONS.SESSIONS) {
                    await this.moveSessionPage(1);
                    return;
                }
                if (this.focusIsArtifactList()) {
                    await this.moveFileSelection(10);
                    return;
                }
                this.scrollCurrentPane(-10);
                return;
            case UI_COMMANDS.EXPAND_HISTORY:
                await this.expandActiveHistory();
                return;
            case UI_COMMANDS.SCROLL_TOP:
                this.scrollCurrentPaneToTop();
                return;
            case UI_COMMANDS.SCROLL_BOTTOM:
                this.scrollCurrentPaneToBottom();
                return;
            case UI_COMMANDS.CANCEL_SESSION:
                await this.cancelActiveSession();
                return;
            case UI_COMMANDS.STOP_TURN:
                await this.stopActiveSessionTurn();
                return;
            case UI_COMMANDS.STEER_TURN:
                await this.steerActiveSessionTurn();
                return;
            case UI_COMMANDS.DONE_SESSION:
                await this.completeActiveSession();
                return;
            case UI_COMMANDS.DELETE_SESSION:
                await this.deleteActiveSession();
                return;
            case UI_COMMANDS.REGENERATE_SESSION:
                await this.regenerateActiveSession();
                return;
            case UI_COMMANDS.OPEN_SET_WORKSPACE:
                await this.openSetWorkspaceModal();
                return;
            case UI_COMMANDS.CLEAR_WORKSPACE:
                await this.clearActiveSessionWorkspace();
                return;
            case UI_COMMANDS.RETRY_WORKSPACE:
                await this.retryActiveSessionWorkspace();
                return;
            case UI_COMMANDS.OPEN_WORKSPACE_FILES:
                this.openWorkspaceFiles();
                return;
            case UI_COMMANDS.PIN_SESSION:
                this.togglePinActiveSession();
                return;
            case UI_COMMANDS.TOGGLE_SELECT_MODE:
                this.toggleSessionSelectMode();
                return;
            case UI_COMMANDS.TOGGLE_SESSION_SELECTION:
                this.toggleActiveSessionSelection();
                return;
            case UI_COMMANDS.CLEAR_SESSION_SELECTION:
                this.clearSessionSelection();
                return;
            case UI_COMMANDS.OPEN_HISTORY_FORMAT:
                this.openHistoryFormat();
                return;
            case UI_COMMANDS.REFRESH_EXECUTION_HISTORY: {
                const sessionId = this.getState().sessions.activeSessionId;
                if (sessionId) {
                    await this.ensureExecutionHistory(sessionId, { force: true });
                }
                return;
            }
            case UI_COMMANDS.EXPORT_EXECUTION_HISTORY: {
                await this.exportExecutionHistory();
                return;
            }
            case UI_COMMANDS.OPEN_ADMIN_CONSOLE:
                await this.openAdminConsole();
                return;
            case UI_COMMANDS.CLOSE_ADMIN_CONSOLE:
                this.closeAdminConsole();
                return;
            case UI_COMMANDS.OPEN_WORKSPACE:
                this.openWorkspace();
                return;
            case UI_COMMANDS.ADMIN_REFRESH_PROFILE:
                await this.refreshAdminProfile();
                return;
            case UI_COMMANDS.ADMIN_SHOW_GHCP:
                // Compatibility command retained for older hosts; the visible
                // destination is now Model Providers.
                this.setAdminSection("providers");
                return;
            case UI_COMMANDS.ADMIN_SHOW_PACKAGES:
                this.setAdminSection("packages");
                return;
            case UI_COMMANDS.ADMIN_SHOW_WORKERS:
                this.setAdminSection("workers");
                return;
            case UI_COMMANDS.ADMIN_WORKERS_REFRESH:
                await this.refreshAdminWorkers();
                return;
            case UI_COMMANDS.ADMIN_PACKAGES_REFRESH:
                await this.refreshAdminAgentPackages();
                return;
            case UI_COMMANDS.ADMIN_PACKAGES_NEXT:
                await this.stepAdminPackageSelection(1);
                return;
            case UI_COMMANDS.ADMIN_PACKAGES_PREV:
                await this.stepAdminPackageSelection(-1);
                return;
            case UI_COMMANDS.ADMIN_BEGIN_EDIT_GHCP_KEY:
                this.beginAdminEditGhcpKey();
                return;
            case UI_COMMANDS.ADMIN_CANCEL_EDIT_GHCP_KEY:
                this.cancelAdminEditGhcpKey();
                return;
            case UI_COMMANDS.ADMIN_SAVE_GHCP_KEY:
                await this.saveAdminGhcpKey();
                return;
            case UI_COMMANDS.ADMIN_CLEAR_GHCP_KEY:
                await this.clearAdminGhcpKey();
                return;
            default:
                return;
        }
    }

    async exportExecutionHistory() {
        const sessionId = this.getState().sessions.activeSessionId;
        if (!sessionId) {
            this.dispatch({ type: "ui/status", text: "No session selected." });
            return;
        }
        if (typeof this.transport.exportExecutionHistory !== "function") {
            this.dispatch({ type: "ui/status", text: "History export is not supported by this transport." });
            return;
        }
        this.dispatch({ type: "ui/status", text: "Exporting execution history..." });
        try {
            const result = await this.transport.exportExecutionHistory(sessionId);
            if (result?.filename) {
                await this.ensureFilesForSession(sessionId, { force: true }).catch(() => null);
                this.dispatch({
                    type: "files/select",
                    sessionId,
                    filename: result.filename,
                });
                this.dispatch({
                    type: "files/selectGlobal",
                    artifactId: `${sessionId}/${result.filename}`,
                });
                await this.ensureFilePreview(sessionId, result.filename, { force: true }).catch(() => null);
            }
            this.dispatch({
                type: "ui/status",
                text: result?.filename
                    ? `History saved as artifact ${result.filename}`
                    : `History exported → ${result?.artifactLink || "artifact created"}`,
            });
        } catch (error) {
            this.dispatch({
                type: "ui/status",
                text: `Export failed: ${error?.message || String(error)}`,
            });
        }
    }
}
