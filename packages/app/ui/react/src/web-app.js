import { normalizeSessionSortMode, normalizeSessionUsage } from "../../core/src/session-sort.js";
import { CONNECTED_SESSIONS_TITLE, sessionSharingState, publicLinkSharingState, SHARED_SIGN_IN_WARNING, SHARING_DISABLED_BY_IDENTITY_POLICY } from "../../core/src/identity-ui.js";
import { canvasFramePolicy } from "../../core/src/identity-canvas.js";
import { normalizeWorkflowLayouts } from "../../core/src/workflow-layouts.js";
import { workflowSessionDetails, workflowStepLogHistory, workflowStepLogScope, workflowStepParent } from "../../core/src/workflow-view.js";
import { ChatCallLine } from "./chat-call-line.js";
import { chatActivityRunHeader } from "../../core/src/chat-activity.js";
import React from "react";
import { MotdOverlay } from "./motd-overlay.js";
import { AdminAddPackageDialog, AdminPackageDetailPane, AdminToolsSandboxesPane, AdminWorkersPane, ConnectedSessionsPane, FeatureFlagsPanel, HtmlArtifactSourcePanel, MotdAdminPanel, ProviderBudgetView, SessionSandboxSection, SandboxTabPanel, WebhookPanel, WorkflowTab, WorkspacePane } from "./lazy-surfaces.js";
import { Segmented } from "./segmented.js";
import { BudgetSheet, SheetField } from "./budget-sheet.js";
import { confirmAdminPackageDelete } from "./admin-package-delete.js";
import { useMobileAdminNavigation, useMobileAdminOverlay } from "./mobile-admin-navigation.js";
import { handleComposerFileDrop, handleImagePaste, hasFileDrag, partitionPromptFiles } from "./image-transfer.js";
import { NativeTaskCard } from "./native-task-card.js";
import { WorkflowToolButton } from "./workflow-tool-button.js";
import {
    normalizeWorkflowPanelHeights, normalizeWorkflowPanelWidths, WORKFLOW_SIDE_TAB, selectWorkflowTabContext, workflowHighlightedSessionId, shownSidePaneTab,
    workflowTabButtonTip,
} from "../../core/src/workflow-owner.js";
import { WORKFLOW_LIFECYCLE_READ_MS, sessionLifecycleStamp, workflowDefinitionsReadDelay, workflowLifecycleNeedsAttention } from "../../core/src/workflow-lifecycle.js";
import { normalizeSidePaneTab } from "../../core/src/state.js";
import { providerDeleteConfirmText } from "../../core/src/controller.js";
import { randomUuid } from "../../core/src/random-id.js";
import { ModalDialog, dialogKey, focusGivenBack } from "./modal-dialog.js";
import { WorkflowInputWait, workflowInputWait } from "./workflow-input-wait.js";
import { themeSoundPlayer } from "./theme-sound-player.js";
import { TWO_FINGER_SWIPE_EVENT, classifyTwoFinger, useSwipeNavigation } from "./swipe-navigation.js";
import { WORKSPACE_CHANGED_EVENT, announceWorkspaceChange, downloadBase64, workspaceToolActivity } from "./workspace-events.js";
import { createCanvasArtifactWatches, handleCanvasArtifactMessage } from "./canvas-artifact-bridge.js";
// createPortal is only invoked by browser-only surfaces (tooltips, toolbar
// slots, and viewport-level dialogs); the import itself is side-effect-free
// and react-dom is a dependency wherever this file loads, so it is safe in the
// shared module.
import { createPortal } from "react-dom";
import { appendAnimatedDotsToRuns, useAnimatedDots, useSpinnerFrame } from "./chat-status.js";
import {
    normalizeMoa,
    ownerKeyForOwner,
    UI_COMMANDS,
    workflowInputPolicyApplies,
    workflowStepLogLines,
    WORKFLOW_SESSION_GLYPH,
    INSPECTOR_TABS,
    ARTIFACT_DOWNLOAD_HINT,
    appReducer,
    canStopSessionTurn,
    computeLegacyLayout,
    createInitialState,
    buildPortalLinks,
    formatPortalLinksForCopy,
    createStore,
    classifyPromptImageContentType,
    AUTO_HISTORY_EVENT_SOFT_CAP,
    formatCompactNumber,
    formatCronTimestampForClient,
    formatHumanDurationSeconds,
    getDiagnosticsSplitAdjustBounds,
    getPromptInputRows,
    getTheme,
    isThemeLight,
    isThemeSurfaceLight,
    themeCodeColors,
    themeWorkflowColors,
    WORKFLOW_COLOR_NAMES,
    themeControlBorder,
    normalizeStoredCanvasPrefs,
    parseTerminalMarkupRuns,
    parseMarkdownLines,
    PilotSwarmUiController,
    tokenizeInlineMarkdown,
    selectActivityPane,
    selectWorkerDetailsPane,
    selectAdminConsole,
    canReadMotd,
    selectArtifactPickerModal,
    selectArtifactUploadModal,
    selectLiveActivityLines,
    selectActiveOutboxMessages,
    selectChatLines,
    selectTranscriptBlocks,
    selectChatPaneChrome,
    selectSessionCollapseBadgeCount,
    sessionGrowsWorkflows,
    selectOutboxOverlayBlocks,
    selectCanvasView,
    selectFileBrowserItems,
    selectArtifactPaneShown,
    selectFilesFilterModal,
    selectFilesScope,
    selectFilesView,
    selectHistoryFormatModal,
    selectInspector,
    selectLogFilterModal,
    selectModelPickerModal,
    selectNavigationError,
    selectReasoningEffortPickerModal,
    selectContextTierPickerModal,
    hasNextStep,
    selectSandboxTab,
    selectSessionToolsSandbox,
    selectRenameSessionModal,
    RENAME_SESSION_MAX_LENGTH,
    getRenameSessionEditableTitle,
    getRenameSessionPrefix,
    selectSessionAgentPickerModal,
    selectSessionGroupNameModal,
    selectSessionWorkspaceModal,
    normalizeSessionWorkspaceView,
    describeSessionWorkspace,
    selectSessionGroupPickerModal,
    selectSessionOwnerFilterModal,
    selectSessionRows,
    isVirtualSessionRowId,
    selectSessionStatusSummary,
    selectStatusBar,
    selectIdentityWaitingBar,
    selectIdentityParkedBar,
    selectThemePickerModal,
    selectTurnControlView,
    selectTurnStateLabel,
    selectSteerAction,
    nextSteerHold,
    STEER_HOLD_MS,
    SESSION_NAV_SETTLE_MS,
    selectConfirmModal,
    identityTokenCountdownText,
    defaultOwnerFilterForPrincipal,
    normalizeStoredLayoutAdjustments,
    normalizeChatReading,
    normalizeThemeSound,
    normalizeStoredSessionViews,
    normalizeStoredPinnedSessionIds,
    normalizeStoredSessionOrder,
    computeFitWidthColumnLayout,
    normalizeTableCellText,
    workflowInputNoteText,
    MOBILE_MEDIA_QUERY,
    PHONE_LANDSCAPE_MEDIA_QUERY,
    matchesMobileViewport,
    normalizeCodeFont,
    resolveCodeFont,
    selectPromptUploadInFlight,
} from "pilotswarm/ui-core";
import { useControllerSelector } from "./use-controller-state.js";
import { PHONE_MEDIA_QUERY, useMediaQuery } from "./use-media-query.js";

// Phones, in either orientation (PHONE_MEDIA_QUERY, use-media-query.js): the one-line composer (no "you" label, the
// blue button steers).
// A touch keyboard (no hover, coarse pointer): its return key adds a line and
// the button sends. With a physical keyboard Enter sends at every width.
const TOUCH_KEYBOARD_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";
const GRID_CELL_WIDTH = 7;
const GRID_CELL_HEIGHT = 19;
const PORTAL_SESSION_COLUMN_RATIO = 0.24;
const PORTAL_SESSION_CHAT_DIVIDER_PX = 16;
const PORTAL_WORKSPACE_GAP_PX = 8;
const PORTAL_MIN_CHAT_COLUMN_PX = 224;
const PORTAL_SESSION_COMPACT_COLUMN_PX = 190;
const PORTAL_SESSION_HIDDEN_COLUMN_PX = 48;
const COMPOSER_NARROW_PX = 480;
const SCROLL_ROW_HEIGHT = 16;
const HISTORY_SCROLL_GESTURE_GAP_MS = 200;
const SCROLL_BOTTOM_EPSILON_PX = 0.5;
const PROGRAMMATIC_SCROLL_TOLERANCE_PX = SCROLL_BOTTOM_EPSILON_PX;
// Minimum downward finger travel (px) while at the top of the chat pane before
// a touch pull counts as a load-older-history request.
const TOUCH_TOP_PULL_THRESHOLD_PX = 56;
const TOUCH_TOP_PULL_MAX_PX = 84;
// How long after the last user-driven scroll event the pane still counts as
// momentum-scrolling (native flick glide), during which programmatic scrollTop
// restores are suppressed so they don't kill the glide.
const TOUCH_MOMENTUM_GRACE_MS = 700;
const PROFILE_SETTINGS_POLL_MS = 5000;
const REASONING_EFFORT_LABELS = new Set(["low", "medium", "high", "xhigh"]);
const LEGACY_BROWSER_PREFERENCE_STORAGE_KEYS = [
    "pilotswarm.theme",
    "pilotswarm.sessionOwnerFilter",
    "pilotswarm.chatFocus",
    "pilotswarm.layoutAdjustments",
    "pilotswarm.pinnedSessions",
];
const LEGACY_BROWSER_PREFERENCE_COOKIE_NAMES = [
    "pilotswarm_theme",
    "pilotswarm_session_owner_filter",
];
const INSPECTOR_TAB_LABELS = {
    sequence: "Sequence",
    logs: "Logs",
    nodes: "Node Map",
    history: "Duroxide Event History",
    files: "Files",
    stats: "Stats",
};
// Glyphs for the icon-only Inspector tab row (labels move into hover/long-press
// tooltips via IconButton, matching the session toolbar treatment).
// COMPONENTS, not codepoints: the text glyphs this row used to carry rendered a
// stroke-weight lighter than the SVG session-toolbar icons, fell back per
// platform, and duplicated each other ("≣" was both Logs and the header Summary
// button). Function declarations hoist, so referencing them up here is fine.
const INSPECTOR_TAB_ICONS = {
    sequence: SequenceGlyph,
    logs: LogsGlyph,
    nodes: NodeMapGlyph,
    history: DuroxideGlyph,
    files: FilesGlyph,
    stats: StatsGlyph,
};

function cycleTabs(tabs, current, delta) {
    const values = Array.isArray(tabs) ? tabs.filter(Boolean) : [];
    if (values.length === 0) return current;
    const index = values.indexOf(current);
    const safeIndex = index === -1 ? 0 : index;
    const nextIndex = (safeIndex + delta + values.length) % values.length;
    return values[nextIndex];
}

function supportsBrowserFileUploads(controller) {
    return typeof controller?.transport?.uploadArtifactFromFile === "function";
}

function supportsPathArtifactUploads(controller) {
    return typeof controller?.transport?.uploadArtifactFromPath === "function";
}

function supportsArtifactBrowser(controller) {
    return typeof controller?.transport?.listArtifacts === "function";
}

function supportsArtifactDelete(controller) {
    return typeof controller?.transport?.deleteArtifact === "function";
}

function supportsLocalFileOpen(controller) {
    return typeof controller?.transport?.openPathInDefaultApp === "function";
}

const WORKFLOW_COMPOSER_NOTE = "Workflow session";
const SESSION_LINK_COPIED_STATUS = "Session link copied to clipboard";
const ARTIFACT_LINK_COPIED_STATUS = "Artifact link copied to clipboard";
// Mirrors SESSION_NAV_SETTLE_MS in the controller: the access probe rides the
// same "wait for the selection to stop moving" rule as the session fetch.
const SESSION_ACCESS_SETTLE_MS = 140;
const SESSION_LINK_PRIVATE_WARNING = "Only people with access can open this link.";

function buildSessionLinkUrl(sessionId) {
    if (!sessionId || typeof window === "undefined" || !window.location) return null;
    return `${window.location.origin}${window.location.pathname}?session=${encodeURIComponent(sessionId)}`;
}

/**
 * Deep link straight to one artifact's preview: `?session=…&artifact=…&view=full`.
 *
 * This is also what "open in a new tab" navigates to. It deliberately does NOT
 * open the artifact's blob URL directly — a blob: document opened at top level
 * runs at the PORTAL's origin, which would hand untrusted artifact markup the
 * signed-in user's bearer token. Routing through the app keeps every byte of
 * artifact HTML inside the sandboxed iframe.
 */
function buildArtifactLinkUrl(sessionId, filename, { fullscreen = true } = {}) {
    const base = buildSessionLinkUrl(sessionId);
    if (!base || !filename) return base;
    return `${base}&artifact=${encodeURIComponent(filename)}${fullscreen ? "&view=full" : ""}`;
}

// Multi-origin link generation (PORTAL_LINK_ORIGINS): set once by the host
// app when the portal config lands. Empty = single-origin behavior. A module
// singleton, deliberately — links are produced from deep inside component
// trees and the origin list is global, immutable config.
let portalLinkOrigins = [];
export function setPortalLinkOrigins(list) {
    portalLinkOrigins = Array.isArray(list) ? list : [];
}
export function getPortalLinkOrigins() {
    return portalLinkOrigins;
}

// The side pane's Workspace tab shows only when this portal serves the
// workspace roots (PORTAL_WORKSPACE_ROOTS). The host app sets it from the
// portal config before the first render; unset, the tab shows.
let portalWorkspaceFiles = true;
export function setPortalWorkspaceFiles(on) {
    portalWorkspaceFiles = on !== false;
}

function copySessionLinkText(url) {
    const text = formatPortalLinksForCopy(buildPortalLinks(url, portalLinkOrigins));
    if (navigator?.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => {});
}

/** Time left on a sign-in request, refreshed every second while the prompt is open. */
function IdentityTokenCountdown({ expiresAt }) {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [expiresAt]);
    const text = identityTokenCountdownText(expiresAt, now);
    return text ? React.createElement("p", { className: "ps-identity-countdown", role: "timer", "aria-live": "off", style: { margin: 0 } }, text) : null;
}

/**
 * One box per entry point, each independently copyable, plus a "Copy all"
 * that takes every labeled line at once.
 *
 * The single shared textarea this replaced forced the sender to hand over
 * both URLs even when they knew which network the recipient was on, and a
 * partial selection out of a monospace blob is fiddly. A sender who knows
 * copies one; a sender who doesn't copies all.
 *
 * Single-origin deployments render exactly one unlabeled row — no labels, no
 * Copy all, nothing to explain.
 */
function MultiOriginLinkRows({ url, keyPrefix, copied, onCopy }) {
    const links = buildPortalLinks(url, portalLinkOrigins);
    const selectOnFocus = (event) => event.currentTarget.select();
    if (links.length <= 1) {
        return React.createElement("div", { className: "ps-link-row" },
            React.createElement("input", {
                className: "ps-link-input", readOnly: true, value: url, onFocus: selectOnFocus,
            }),
            React.createElement("button", {
                type: "button", className: "ps-mini-button", onClick: () => onCopy(keyPrefix, url),
            }, copied === keyPrefix ? "Copied" : "Copy"));
    }
    const allKey = `${keyPrefix}:all`;
    return React.createElement("div", { className: "ps-link-origins" },
        links.map((link, index) => {
            const key = `${keyPrefix}:${index}`;
            return React.createElement("div", { className: "ps-link-origin", key },
                React.createElement("div", { className: "ps-link-origin-label" }, link.label),
                React.createElement("div", { className: "ps-link-row" },
                    React.createElement("input", {
                        className: "ps-link-input", readOnly: true, value: link.url,
                        "aria-label": `${link.label} link`, onFocus: selectOnFocus,
                    }),
                    React.createElement("button", {
                        type: "button", className: "ps-mini-button",
                        onClick: () => onCopy(key, link.url),
                    }, copied === key ? "Copied" : "Copy")));
        }),
        React.createElement("div", { className: "ps-link-copy-all" },
            React.createElement("button", {
                type: "button", className: "ps-mini-button",
                onClick: () => onCopy(allKey, formatPortalLinksForCopy(links)),
            }, copied === allKey ? "Copied all" : "Copy all")));
}

// Best-effort probe: is this session's deep link openable only by the owner/
// admins right now (private, with no targeted grants)? Used to warn in the
// copy-link dialog. Failure resolves false (no warning).
async function resolveSessionLinkWarn(controller, sessionId) {
    try {
        const transport = controller.transport;
        if (typeof transport?.getSessionAccess === "function") {
            const access = await transport.getSessionAccess(sessionId);
            if ((access?.visibility || "private") === "private") {
                const shares = typeof transport.listSessionShares === "function"
                    ? await transport.listSessionShares(sessionId).catch(() => [])
                    : [];
                return !Array.isArray(shares) || shares.length === 0;
            }
        }
    } catch {
        // Fall through to no warning.
    }
    return false;
}

function clearBrowserPreferenceCache() {
    if (typeof window === "undefined") return;
    try {
        for (const key of LEGACY_BROWSER_PREFERENCE_STORAGE_KEYS) {
            window.localStorage.removeItem(key);
        }
    } catch {}
    try {
        for (const name of LEGACY_BROWSER_PREFERENCE_COOKIE_NAMES) {
            document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
        }
    } catch {}
}

function normalizeProfileSettings(settings) {
    const candidate = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
    const normalized = {};
    if (hasOwn(candidate, "sessionSortMode")) normalized.sessionSortMode = normalizeSessionSortMode(candidate.sessionSortMode);
    if (hasOwn(candidate, "sessionUsedAt")) normalized.sessionUsedAt = normalizeSessionUsage(candidate.sessionUsedAt);
    if (hasOwn(candidate, "moa")) normalized.moa = normalizeMoa(candidate.moa);
    if (typeof candidate.themeId === "string" && candidate.themeId.trim()) {
        normalized.themeId = candidate.themeId.trim();
    }
    if (typeof candidate.sessionDetailCollapsed === "boolean") {
        normalized.sessionDetailCollapsed = candidate.sessionDetailCollapsed;
    }
    // The agent picker's per-person usage counts, which drive its DEFAULT
    // "Most used" sort. This whitelist drops anything unlisted, and the store
    // REPLACES the settings document rather than merging — so leaving this out
    // meant the controller wrote a count and the portal's next save erased it,
    // within a second, every time. The sort had nothing to sort by and nobody
    // saw an error.
    //
    // Kept as a plain {agentName: count} map, bounded so a long-lived profile
    // cannot grow without limit: counts must be finite positive numbers, and
    // only the busiest names survive.
    if (candidate.agentPickerUsage && typeof candidate.agentPickerUsage === "object"
        && !Array.isArray(candidate.agentPickerUsage)) {
        const usage = {};
        for (const [name, count] of Object.entries(candidate.agentPickerUsage)) {
            const n = Number(count);
            if (typeof name === "string" && name && Number.isFinite(n) && n > 0) {
                usage[name] = Math.min(Math.round(n), 1e6);
            }
        }
        const kept = Object.entries(usage).sort((a, b) => b[1] - a[1]).slice(0, 200);
        if (kept.length > 0) normalized.agentPickerUsage = Object.fromEntries(kept);
    }
    if (typeof candidate.touchScale === "boolean") {
        normalized.touchScale = candidate.touchScale;
    }
    if (typeof candidate.touchScaleMobile === "boolean") {
        normalized.touchScaleMobile = candidate.touchScaleMobile;
    }
    // Desktop only. A phone must not invent a mobile slot; it carries this
    // object through unchanged when the save path passes it in.
    if (hasOwn(candidate, "chatReading")) {
        const chatReading = normalizeChatReading(candidate.chatReading);
        if (chatReading) normalized.chatReading = chatReading;
    }
    // Theme sound, one slot per device class (like touch size).
    if (hasOwn(candidate, "themeSound")) {
        const themeSound = normalizeThemeSound(candidate.themeSound);
        if (themeSound) normalized.themeSound = themeSound;
    }
    if (hasOwn(candidate, "themeSoundMobile")) {
        const themeSoundMobile = normalizeThemeSound(candidate.themeSoundMobile);
        if (themeSoundMobile) normalized.themeSoundMobile = themeSoundMobile;
    }
    // The code font, one choice for every device.
    if (hasOwn(candidate, "codeFont")) {
        const codeFont = normalizeCodeFont(candidate.codeFont);
        if (codeFont) normalized.codeFont = codeFont;
    }
    if (hasOwn(candidate, "sessionOwnerFilter") && candidate.sessionOwnerFilter && typeof candidate.sessionOwnerFilter === "object") {
        const storedFilter = candidate.sessionOwnerFilter;
        // Profiles saved before the "Shared with me" bucket existed have no
        // includeShared key; default it on so shared sessions stay visible for
        // existing users. An explicit false (the user turned it off) is kept.
        normalized.sessionOwnerFilter = hasOwn(storedFilter, "includeShared")
            ? storedFilter
            : { ...storedFilter, includeShared: true };
    }
    if (hasOwn(candidate, "layoutAdjustments")) {
        normalized.layoutAdjustments = normalizeStoredLayoutAdjustments(candidate.layoutAdjustments);
    }
    if (hasOwn(candidate, "pinnedSessionIds")) {
        normalized.pinnedSessionIds = normalizeStoredPinnedSessionIds(candidate.pinnedSessionIds);
    }
    if (hasOwn(candidate, "sessionOrder")) {
        normalized.sessionOrder = normalizeStoredSessionOrder(candidate.sessionOrder);
    }
    if (hasOwn(candidate, "collapsedSessionIds")) {
        normalized.collapsedSessionIds = normalizeStoredCollapsedSessionIdsToArray(candidate.collapsedSessionIds);
    }
    // Plan 3 (R6): the parent sessions whose Terminated row is open (a Set in state, a sorted array here). A parent is a
    // real session, never a folder or a Terminated row.
    if (hasOwn(candidate, "openTerminatedSessionIds")) {
        normalized.openTerminatedSessionIds = normalizeStoredCollapsedSessionIdsToArray(candidate.openTerminatedSessionIds)
            .filter((id) => !isVirtualSessionRowId(id));
    }
    if (hasOwn(candidate, "activeSessionId")) {
        const id = candidate.activeSessionId == null ? null : String(candidate.activeSessionId).trim();
        normalized.activeSessionId = id || null;
    }
    if (candidate.rightPaneMode === "canvas" || candidate.rightPaneMode === "panes") {
        normalized.rightPaneMode = candidate.rightPaneMode;
    }
    // The two independent desktop columns. This normalizer WHITELISTS keys, so
    // an unlisted one is dropped on the way to the server without a word —
    // which is exactly how a toggle looks like it never persisted.
    if (hasOwn(candidate, "desktopPanes") && candidate.desktopPanes && typeof candidate.desktopPanes === "object") {
        normalized.desktopPanes = {
            canvasOpen: candidate.desktopPanes.canvasOpen === true,
            diagnosticsOpen: candidate.desktopPanes.diagnosticsOpen === true,
            zen: candidate.desktopPanes.zen === true,
            // The Workflow tab is a side tab too (L1): a profile that maps it to "canvas" turns the right block back to the
            // canvas on the next profile read (owner feedback 2026-11-06, "the canvas pops back up").
            sideTab: normalizeSidePaneTab(candidate.desktopPanes.sideTab),
        };
    }
    if (hasOwn(candidate, "canvasPrefs")) {
        normalized.canvasPrefs = normalizeStoredCanvasPrefs(candidate.canvasPrefs);
    }
    // Per-session desktop views: columns open + right-side sizes, per session
    // and device slot. Whitelisted like everything else here, or the save
    // would silently drop it.
    if (hasOwn(candidate, "sessionViews")) {
        normalized.sessionViews = normalizeStoredSessionViews(candidate.sessionViews);
    }
    // Where the person moved each workflow's step boxes (batch 6, f-03), bounded: see workflow-layouts.js.
    if (hasOwn(candidate, "workflowLayouts")) {
        normalized.workflowLayouts = normalizeWorkflowLayouts(candidate.workflowLayouts);
    }
    // The Workflow tab's bottom panel height per device class (owner feedback 2026-11-06).
    if (hasOwn(candidate, "workflowPanelHeights")) {
        normalized.workflowPanelHeights = normalizeWorkflowPanelHeights(candidate.workflowPanelHeights);
    }
    // OF-S2-1: the side panel's width in full screen and zen.
    if (hasOwn(candidate, "workflowPanelWidths")) {
        normalized.workflowPanelWidths = normalizeWorkflowPanelWidths(candidate.workflowPanelWidths);
    }
    // Phones and desktops keep SEPARATE view preferences: rich prose reads well
    // on a wide transcript and poorly in a 390px column, so a single shared
    // value would have each device overwriting the other's choice.
    return normalized;
}


/** True on phone-sized viewports — the device class that owns the mobile slot. */
function isNarrowViewport() {
    return matchesMobileViewport();
}

/** Profile key this device reads and writes. */

/** The key belonging to the OTHER device class. */

/**
 * The "Mobile" (touch-scale) preference is per DEVICE CLASS:
 * it describes how big the type and hit targets should be on the screen you are
 * actually looking at, so turning it on from a phone must not scale up the
 * desktop. It is otherwise orthogonal to the theme — it lives in the theme
 * picker's footer only because that is the "how this looks" surface.
 *
 * Note the desktop slot keeps the legacy name `touchScale`, so profiles written
 * before the split keep working on desktop with no migration.
 */
function touchScaleKey() {
    return isNarrowViewport() ? "touchScaleMobile" : "touchScale";
}

/** The touch-scale key belonging to the OTHER device class. */
function otherTouchScaleKey() {
    return isNarrowViewport() ? "touchScale" : "touchScaleMobile";
}

function normalizeStoredCollapsedSessionIdsToArray(value) {
    if (value instanceof Set) {
        const out = [];
        for (const entry of value) {
            const id = String(entry || "").trim();
            if (id) out.push(id);
        }
        out.sort();
        return out;
    }
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of value) {
        const id = String(entry || "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    out.sort();
    return out;
}

function hasOwn(value, key) {
    return Boolean(value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key));
}

function profileViewState(root) {
    return {
        ...root.ui, ...root.ui.layout,
        ownerFilter: root.sessions.ownerFilter, pinnedIds: root.sessions.pinnedIds,
        manualOrder: root.sessions.manualOrder, sessionSortMode: root.sessions.sortMode, sessionUsedAt: root.sessions.usedAt, collapsedSessionIds: root.sessions.collapsedIds,
        openTerminatedSessionIds: root.sessions.openTerminatedIds,
        // Review UI-8: a Workflow selected under its session is saved as the selection (a reload selects it again).
        activeSessionId: workflowHighlightedSessionId(root.sessions), canvasPrefs: root.canvas?.prefs,
    };
}

function profileSettingsFromViewState(state, preservedOtherTouchScale = null, preservedRightPaneMode = null, preservedDesktopPanes = null) {
    return normalizeProfileSettings({
        ...(state.moa ? { moa: state.moa } : {}),
        themeId: state.themeId,
        [touchScaleKey()]: state.touchScale,
        sessionDetailCollapsed: state.sessionDetailCollapsed,
        sessionOwnerFilter: state.ownerFilter,
        layoutAdjustments: {
            paneAdjust: state.paneAdjust,
            sessionPaneAdjust: state.sessionPaneAdjust,
            portalSessionColumnAdjust: state.portalSessionColumnAdjust,
            activityPaneAdjust: state.activityPaneAdjust,
            canvasPaneAdjust: state.canvasPaneAdjust,
            diagnosticsPaneAdjust: state.diagnosticsPaneAdjust,
            diagnosticsSplitAdjust: state.diagnosticsSplitAdjust,
        },
        pinnedSessionIds: state.pinnedIds,
        sessionOrder: state.manualOrder,
        sessionSortMode: state.sessionSortMode,
        sessionUsedAt: state.sessionUsedAt,
        collapsedSessionIds: state.collapsedSessionIds,
        openTerminatedSessionIds: state.openTerminatedSessionIds,
        activeSessionId: state.activeSessionId,
        // rightPaneMode describes the DESKTOP right column; a phone has no
        // such column (its canvas surface is a nav tab), so a phone must not
        // write its own value — it preserves the last-known stored one, or a
        // desktop that flipped to canvas would be flipped back by the phone's
        // next save.
        //
        // desktopPanes replaces it and is preserved the same way, for the same
        // reason. rightPaneMode is still written so a rolled-back build reads
        // something sane.
        ...(isNarrowViewport()
            ? {
                ...(preservedRightPaneMode === "canvas" || preservedRightPaneMode === "panes"
                    ? { rightPaneMode: preservedRightPaneMode }
                    : {}),
                ...(preservedDesktopPanes && typeof preservedDesktopPanes === "object"
                    ? { desktopPanes: preservedDesktopPanes }
                    : {}),
            }
            : {
                rightPaneMode: state.canvasOpen ? "canvas" : "panes",
                desktopPanes: { canvasOpen: state.canvasOpen === true, diagnosticsOpen: state.diagnosticsOpen === true, zen: state.canvasZen === true, sideTab: normalizeSidePaneTab(state.sidePaneTab) },
            }),
        canvasPrefs: state.canvasPrefs,
        // Written from BOTH device classes: a phone carries the desktop's
        // per-session views through its saves untouched (the reducer never
        // records on a phone), so a phone save cannot erase them.
        sessionViews: state.sessionViews,
        // The step boxes the person moved (f-03), once there is anything: from
        // both device classes, as the places are the person's, not the screen's.
        ...(state.workflowLayouts && typeof state.workflowLayouts === "object"
            ? { workflowLayouts: state.workflowLayouts }
            : {}),
        // The bottom panel heights, once there is one: from both device classes (each keeps the other's).
        ...(state.workflowPanelHeights && Object.keys(state.workflowPanelHeights).length
            ? { workflowPanelHeights: state.workflowPanelHeights }
            : {}),
        // The side panel's width (OF-S2-1), once there is one: a phone carries the desktop's through its saves.
        ...(state.workflowPanelWidths && Object.keys(state.workflowPanelWidths).length
            ? { workflowPanelWidths: state.workflowPanelWidths }
            : {}),
        // setCurrentUserProfileSettings REPLACES the settings object, so the
        // other device class's slot has to be written back verbatim or saving
        // from a desktop would wipe the phone's preference (and vice versa).
        ...(typeof preservedOtherTouchScale === "boolean"
            ? { [otherTouchScaleKey()]: preservedOtherTouchScale }
            : {}),
        // State-owned (ui.agentPickerUsage), so the save effect, the poll's
        // before/after comparisons and the defaults all build the SAME shape.
        // A preserved ref here, refreshed only by the 5s poll, both lost the
        // count to the next save and made the poll's comparison JSON differ
        // from the save baseline forever — after which remote settings never
        // applied again on that device.
        ...(state.agentPickerUsage && typeof state.agentPickerUsage === "object"
            && Object.keys(state.agentPickerUsage).length > 0
            ? { agentPickerUsage: state.agentPickerUsage }
            : {}),
        // Held in state on every device so a narrow window still carries the
        // stored values: widening it must not fall back to defaults and then
        // save them over the person's choice. Their USE is gated by width (the
        // reading column only on the desktop chat; each sound slot only on its
        // own side of the phone breakpoint).
        chatReading: state.chatReading,
        ...(state.themeSound ? { themeSound: state.themeSound } : {}),
        ...(state.themeSoundMobile ? { themeSoundMobile: state.themeSoundMobile } : {}),
        ...(state.codeFont ? { codeFont: state.codeFont } : {}),
    });
}

function buildDefaultProfileSettingsFromState(state, preservedOtherTouchScale = null, preservedRightPaneMode = null) {
    return normalizeProfileSettings({
        ...(state?.ui?.moa ? { moa: state.ui.moa } : {}),
        themeId: state?.ui?.themeId,
        [touchScaleKey()]: state?.ui?.touchScale,
        sessionDetailCollapsed: state?.ui?.sessionDetailCollapsed,
        // Derive the owner-filter default from the RESOLVED principal, never a
        // snapshot of state.sessions.ownerFilter — at mount that snapshot is
        // still {all:true} (principal not yet applied), and using it as the
        // "no persisted filter" fallback would drift an authenticated user's
        // saved filter to All (or, mid-resolve, hide their own sessions). This
        // guarantees the fallback is always Me+System for a signed-in user.
        sessionOwnerFilter: defaultOwnerFilterForPrincipal(state?.auth?.principal ?? null),
        layoutAdjustments: state?.ui?.layout,
        pinnedSessionIds: state?.sessions?.pinnedIds,
        sessionOrder: state?.sessions?.manualOrder,
        sessionSortMode: state?.sessions?.sortMode,
        sessionUsedAt: state?.sessions?.usedAt,
        collapsedSessionIds: state?.sessions?.collapsedIds,
        openTerminatedSessionIds: state?.sessions?.openTerminatedIds,
        activeSessionId: state?.sessions?.activeSessionId,
        ...(isNarrowViewport()
            ? (preservedRightPaneMode === "canvas" || preservedRightPaneMode === "panes"
                ? { rightPaneMode: preservedRightPaneMode }
                : {})
            : {
                rightPaneMode: state?.ui?.rightPaneMode,
                desktopPanes: {
                    canvasOpen: state?.ui?.canvasOpen === true,
                    diagnosticsOpen: state?.ui?.diagnosticsOpen === true,
                    zen: state?.ui?.canvasZen === true,
                    sideTab: normalizeSidePaneTab(state?.ui?.sidePaneTab),
                },
            }),
        canvasPrefs: state?.canvas?.prefs,
        ...(typeof preservedOtherTouchScale === "boolean"
            ? { [otherTouchScaleKey()]: preservedOtherTouchScale }
            : {}),
    });
}

function materializeProfileSettings(remoteSettings, defaults) {
    const normalizedRemote = normalizeProfileSettings(remoteSettings);
    const normalizedDefaults = normalizeProfileSettings(defaults);
    // No-defaults rule for per-device and toggle-like fields: when the remote
    // profile lacks a key, do NOT synthesize a default — the poll runs every
    // few seconds, and a synthesized value would clobber a fresh local change
    // the server has not persisted yet. An omitted key leaves the
    // profileSettings/apply guards preserving the current value.
    return normalizeProfileSettings({
        ...(hasOwn(normalizedRemote, "moa") ? { moa: normalizedRemote.moa } : {}),
        themeId: hasOwn(normalizedRemote, "themeId")
            ? normalizedRemote.themeId
            : normalizedDefaults.themeId,
        sessionOwnerFilter: hasOwn(normalizedRemote, "sessionOwnerFilter")
            ? normalizedRemote.sessionOwnerFilter
            : normalizedDefaults.sessionOwnerFilter,
        layoutAdjustments: hasOwn(normalizedRemote, "layoutAdjustments")
            ? normalizedRemote.layoutAdjustments
            : normalizedDefaults.layoutAdjustments,
        pinnedSessionIds: hasOwn(normalizedRemote, "pinnedSessionIds")
            ? normalizedRemote.pinnedSessionIds
            : normalizedDefaults.pinnedSessionIds,
        // This merge rebuilds the settings object key by key, so a key omitted
        // here is DROPPED at startup — and the save effect then writes the
        // empty value straight back over the stored one. Leaving sessionOrder
        // out made every placement survive exactly until the next reload.
        sessionSortMode: normalizedRemote.sessionSortMode ?? normalizedDefaults.sessionSortMode,
        sessionUsedAt: normalizedRemote.sessionUsedAt ?? normalizedDefaults.sessionUsedAt,
        sessionOrder: hasOwn(normalizedRemote, "sessionOrder")
            ? normalizedRemote.sessionOrder
            : normalizedDefaults.sessionOrder,
        ...(hasOwn(normalizedRemote, "collapsedSessionIds")
            ? { collapsedSessionIds: normalizedRemote.collapsedSessionIds }
            : {}),
        // Same no-defaults rule: a profile without it leaves the open Terminated rows as they are.
        ...(hasOwn(normalizedRemote, "openTerminatedSessionIds")
            ? { openTerminatedSessionIds: normalizedRemote.openTerminatedSessionIds }
            : {}),
        ...(hasOwn(normalizedRemote, "activeSessionId")
            ? { activeSessionId: normalizedRemote.activeSessionId }
            : {}),
        // Apply only the slot this device owns. The other is preserved by the
        // save path (see profileSettingsFromViewState), not applied here — it
        // describes a screen size we are not on.
        // Canvas keys follow the same no-defaults rule: the poll must not
        // clobber a local flip/badge advance the server has not persisted yet.
        // An omitted key leaves the profileSettings/apply guards preserving
        // the current value.
        ...(hasOwn(normalizedRemote, "desktopPanes")
            ? { desktopPanes: normalizedRemote.desktopPanes }
            : {}),
        ...(hasOwn(normalizedRemote, "sessionViews")
            ? { sessionViews: normalizedRemote.sessionViews }
            : {}),
        ...(hasOwn(normalizedRemote, "rightPaneMode")
            ? { rightPaneMode: normalizedRemote.rightPaneMode }
            : {}),
        ...(hasOwn(normalizedRemote, "canvasPrefs")
            ? { canvasPrefs: normalizedRemote.canvasPrefs }
            : {}),
        // touchScale was missing from this merge entirely, which is why the
        // "Mobile" checkbox never survived a reload: the save path wrote it,
        // but nothing ever read it back, and the reducer's hasTouchScale guard
        // then preserved the default. Same no-defaults rule —
        // synthesizing one here would let a poll clobber a fresh local toggle.
        ...(hasOwn(normalizedRemote, touchScaleKey())
            ? { touchScale: normalizedRemote[touchScaleKey()] }
            // Never inherit the other device class's preference.
            : {}),
        // Desktop preferences are hydrated at every width (their use is
        // gated, not their storage). No default here: an omitted key leaves
        // the current value alone.
        ...(hasOwn(normalizedRemote, "chatReading")
            ? { chatReading: normalizedRemote.chatReading }
            : {}),
        ...(hasOwn(normalizedRemote, "themeSound")
            ? { themeSound: normalizedRemote.themeSound }
            : {}),
        ...(hasOwn(normalizedRemote, "themeSoundMobile")
            ? { themeSoundMobile: normalizedRemote.themeSoundMobile }
            : {}),
        ...(hasOwn(normalizedRemote, "codeFont")
            ? { codeFont: normalizedRemote.codeFont }
            : {}),
        // Read back for the same reason as touchScale above: written but never
        // merged means the fold state resets on every reload. No default here
        // either — absent must stay absent so a poll cannot overwrite a toggle
        // the person just made.
        ...(hasOwn(normalizedRemote, "sessionDetailCollapsed")
            ? { sessionDetailCollapsed: normalizedRemote.sessionDetailCollapsed }
            : {}),
        ...(hasOwn(normalizedRemote, "agentPickerUsage")
            ? { agentPickerUsage: normalizedRemote.agentPickerUsage }
            : {}),
        // Same rule: an absent key leaves the places this tab has.
        ...(hasOwn(normalizedRemote, "workflowLayouts")
            ? { workflowLayouts: normalizedRemote.workflowLayouts }
            : {}),
        ...(hasOwn(normalizedRemote, "workflowPanelHeights")
            ? { workflowPanelHeights: normalizedRemote.workflowPanelHeights }
            : {}),
        ...(hasOwn(normalizedRemote, "workflowPanelWidths")
            ? { workflowPanelWidths: normalizedRemote.workflowPanelWidths }
            : {}),
    });
}

const profileSaveQueues = new WeakMap();
async function saveProfileSettings(controller, settings) {
    if (typeof controller?.transport?.setCurrentUserProfileSettings !== "function") return null;
    // Whole-document writes must arrive in edit order. A slow earlier request
    // must never land after a newer layout and erase it.
    const previous = profileSaveQueues.get(controller) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => controller.transport.setCurrentUserProfileSettings({
        settings: normalizeProfileSettings(settings),
    }));
    profileSaveQueues.set(controller, next);
    try { return await next; }
    finally { if (profileSaveQueues.get(controller) === next) profileSaveQueues.delete(controller); }
}

function getVisibleInspectorTabs(controller) {
    return supportsArtifactBrowser(controller)
        ? INSPECTOR_TABS
        : INSPECTOR_TABS.filter((tab) => tab !== "files");
}

function shallowEqualObject(left, right) {
    if (Object.is(left, right)) return true;
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!Object.is(left[key], right[key])) return false;
    }
    return true;
}

function clampNumber(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * Below this, releasing a drag CLOSES the column rather than leaving a sliver.
 *
 * "Resized to 0 toggles it off" is the rule, but a pointer rarely lands on
 * exactly 0 — without a threshold you get a 3px column you cannot read, cannot
 * grab, and did not ask for. 120px is about the narrowest either column is
 * still useful at.
 */
const PORTAL_COLUMN_SNAP_CLOSED_PX = 120;

/** Width of the draggable track between the canvas and diagnostics columns. */
const PORTAL_COLUMN_RESIZER_PX = 16;

/**
 * The narrowest the canvas should OPEN at. Not a clamp — drag it smaller if
 * you like, or drag it away entirely.
 *
 * A canvas is a rendered page being looked at, so it needs enough width for a
 * normal document column. The inherited fr split left it near 200px.
 */
const PORTAL_CANVAS_MIN_PX = 480;

/**
 * The widths the two optional columns OPEN at, in pixels. 2:1 — the canvas is
 * the thing being looked at; diagnostics is a readout beside it.
 *
 * Pixels, not shares of the window, because of the rule the fr model broke:
 * when a column closes, the freed space goes to chat + sessions — never to
 * the surviving column. A pane owns its width; chat flexes.
 */
const PORTAL_CANVAS_COL_DEFAULT_PX = 640;
const PORTAL_DIAG_COL_DEFAULT_PX = 320;
/** The zen chat rail's width until a person drags it (and what a double-click on its seam restores). */
const PORTAL_ZEN_RAIL_DEFAULT_PX = 380;
/** How far one arrow key moves a column seam. */
const PORTAL_COLUMN_KEY_STEP_PX = 24;

/**
 * The right block's columns as they are ON SCREEN, as pixel deltas from each column's opening width (of-03), and how
 * far the block may still grow: what session can give before it reaches its floor.
 *
 * A stored width can be larger than the width shown. The grid caps the right block at the window minus session's floor,
 * and with both columns open diagnostics only gets what the canvas's fixed width leaves; so a narrower window, a wide
 * sessions column, a key press past the cap, or opening both columns on a small screen leaves the stored widths ahead
 * of the screen. The seams used to start from the stored widths: the seam a person dragged then did not move until the
 * hidden excess was unwound, or the other seam moved instead. Every seam now starts from these shown widths.
 * Null for a column that is not on screen, and for Diagnostics while it is squeezed below the snap width (a window
 * narrowed under a wide canvas leaves it at 0px): its stored width is kept, so it gets that width back first as the
 * canvas narrows, instead of the squeeze being remembered.
 *
 * How far the block may still grow is what the grid's cap on it leaves (the workspace minus the resizer track and the
 * reserve beside it: the session list, its 32px and session's floor, data-right-reserve), and never more than session can
 * give. Session alone was not enough: the session list keeps its width (0.8.9), so with the cap reached session is still a
 * few pixels over its floor, and each drag or key grew the canvas by them while the block could not grow: Diagnostics
 * paid, down to 0px with its toggle still on (of-03).
 */
function measureRightBlock(handle) {
    const grid = handle?.closest?.(".ps-workspace-grid");
    if (!grid) return null;
    const box = (element) => (element ? element.getBoundingClientRect().width : null);
    const host = grid.querySelector(":scope > .ps-workspace-column-host");
    const hostWidth = box(host) ?? 0;
    const canvas = box(host?.querySelector(":scope > .ps-canvas-layer:not(.is-hidden):not(.is-maximized)"));
    const diagnostics = box(host?.querySelector(":scope > .ps-workspace-column:not(.is-artifact)"));
    const chat = box(grid.querySelector(":scope > .ps-workspace-main-grid > .ps-workspace-pane-slot:last-child"));
    const chatRoom = chat === null ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(chat - PORTAL_MIN_CHAT_COLUMN_PX));
    let capRoom = Number.POSITIVE_INFINITY;
    const reserve = Number(grid.getAttribute("data-right-reserve"));
    if (grid.hasAttribute("data-right-reserve") && Number.isFinite(reserve) && typeof window !== "undefined") {
        const css = window.getComputedStyle(grid);
        const content = grid.clientWidth - (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0);
        const track = parseFloat(String(css.gridTemplateColumns || "").trim().split(/\s+/)[1]);
        capRoom = Math.max(0, Math.floor(content - (Number.isFinite(track) ? track : 16) - reserve - hostWidth));
    }
    return {
        // A canvas wider than its host is cut off by the grid: only the part on screen counts.
        canvasAdjust: canvas === null ? null : Math.round(Math.min(canvas, hostWidth)) - PORTAL_CANVAS_COL_DEFAULT_PX,
        diagnosticsAdjust: diagnostics === null || diagnostics < PORTAL_COLUMN_SNAP_CLOSED_PX
            ? null : Math.round(diagnostics) - PORTAL_DIAG_COL_DEFAULT_PX,
        chatSpare: Math.min(chatRoom, capRoom),
    };
}

/**
 * Store the shown widths (measureRightBlock) for the columns on screen, so a seam moves from where it is. A difference
 * under 2px is rounding, not a hidden excess, and is left alone. Nothing on screen changes: the block already shows
 * these widths.
 */
function adoptShownRightWidths(controller, shown) {
    if (!shown) return;
    const layout = controller.getState()?.ui?.layout || {};
    if (shown.canvasAdjust !== null && Math.abs(shown.canvasAdjust - (Number(layout.canvasPaneAdjust) || 0)) >= 2) {
        controller.dispatch({ type: "ui/canvasPaneAdjust", canvasPaneAdjust: shown.canvasAdjust });
    }
    if (shown.diagnosticsAdjust !== null && Math.abs(shown.diagnosticsAdjust - (Number(layout.diagnosticsPaneAdjust) || 0)) >= 2) {
        controller.dispatch({ type: "ui/diagnosticsPaneAdjust", diagnosticsPaneAdjust: shown.diagnosticsAdjust });
    }
}


function portalSessionAvailableWidth(width) {
    return Math.max(0, (Math.max(0, Number(width) || 0)) - PORTAL_SESSION_CHAT_DIVIDER_PX - (PORTAL_WORKSPACE_GAP_PX * 2));
}

/**
 * The session list's width comes from the WHOLE workspace (sessions, chat and
 * any canvas or diagnostics column), not from the share left beside those
 * columns. A session with its canvas open used to shrink the list, so flipping
 * between sessions made it jump. Now an open column takes its width from chat;
 * the list gives way only where chat would fall below its floor.
 * `mainWidth` is the sessions + chat grid; `workspaceWidth` defaults to it.
 */
function portalSessionColumnBounds(mainWidth, workspaceWidth = mainWidth) {
    const baseWidth = portalSessionAvailableWidth(workspaceWidth || mainWidth) * PORTAL_SESSION_COLUMN_RATIO;
    const maxSessionWidth = Math.max(0, portalSessionAvailableWidth(mainWidth) - PORTAL_MIN_CHAT_COLUMN_PX);
    return {
        baseWidth,
        minAdjust: -baseWidth,
        maxAdjust: maxSessionWidth - baseWidth,
    };
}

function portalSessionColumnWidth(mainWidth, adjust, workspaceWidth = mainWidth) {
    const bounds = portalSessionColumnBounds(mainWidth, workspaceWidth);
    return clampNumber(bounds.baseWidth + (Number(adjust) || 0), 0, bounds.baseWidth + bounds.maxAdjust);
}

function portalSessionColumnMode(width) {
    if (width <= PORTAL_SESSION_HIDDEN_COLUMN_PX) return "hidden";
    if (width <= PORTAL_SESSION_COMPACT_COLUMN_PX) return "compact";
    return "wrap";
}

function getStatePromptRows(state) {
    const promptRows = Number(state?.ui?.promptRows);
    return Number.isFinite(promptRows) && promptRows > 0
        ? promptRows
        : getPromptInputRows(state?.ui?.prompt || "");
}

function computeStateLayout(state) {
    return computeLegacyLayout({
        width: state.ui.layout?.viewportWidth ?? 120,
        height: state.ui.layout?.viewportHeight ?? 40,
    }, state.ui.layout?.paneAdjust ?? 0, getStatePromptRows(state), state.ui.layout?.sessionPaneAdjust ?? 0);
}

function getPortalInspectorContentWidth(paneWidth, inspectorTab, mobile = false) {
    // The sequence view once reserved 3 extra columns here so that "content
    // that fits visually does not trip a cosmetic x-scrollbar". That was a
    // fudge for a real bug: every sequence line was padded to the full width,
    // including the final column whose trailing spaces align nothing, so with
    // white-space:pre the content box always measured exactly the pane width
    // and any rounding tipped it into a permanent scrollbar. The padding is now
    // trimmed at the source (see trimTrailingRunPad in ui-core selectors), so
    // the guard would only throw away 3 usable columns.
    //
    // A PHONE still needs a margin, for a different reason: the column count
    // is derived from an assumed character cell, and iOS Safari's monospace
    // fallback renders wider than the desktop's. A grid sized to the exact
    // pane there overflows by a chunk, and the reader meets a view scrolled
    // sideways with its timestamps and STATS header sliced off. Two columns of
    // slack absorb the metric difference.
    return Math.max(20, paneWidth - (mobile ? 6 : 4));
}

// The portal's mono face is a bundled web font with font-display: swap, so the
// first paint can measure the fallback face. Every column probe re-measures
// when a font finishes loading; the fallback (Consolas on Windows) is narrower
// than the real face, and a stale count wraps lines past the pane edge.
function onWebFontsLoaded(callback) {
    const fonts = typeof document !== "undefined" ? document.fonts : null;
    if (!fonts || typeof fonts.addEventListener !== "function") return () => {};
    fonts.addEventListener("loadingdone", callback);
    return () => fonts.removeEventListener("loadingdone", callback);
}

/**
 * The pane's own truth for content width, in character columns.
 *
 * Character-cell panes (chat code fences and tables, the sequence grid, the
 * stats boxes) were sized from the legacy terminal layout model's split of a
 * window-level probe — a model that knows nothing about the portal's
 * draggable grid columns, so its imagined pane widths drift arbitrarily far
 * from the real ones. Content rendered for the imagined width then spills
 * out of the real pane (sequence), arrives pre-sliced behind a sideways
 * scroll (stats), or wraps absurdly narrow (a JSON fence at ~19 columns).
 *
 * This hook measures the actual panel node: its content box, and a probe in
 * its own rendered line font (the same technique as the mobile inspector
 * clamp below, which proved the window-level probe "able to lie"). Returns
 * null until the first measurement lands — callers fall back to the legacy
 * width for that first paint. Re-measures on real size changes, trailing
 * debounced so a splitter drag re-wraps once at the end, not per tick.
 */
function useMeasuredPaneColumns({ slack = 1, debounceMs = 120 } = {}) {
    const [cols, setCols] = React.useState(null);
    const stateRef = React.useRef({ node: null, observer: null, timer: null, frame: null, unfonts: null });
    const attachRef = React.useCallback((node) => {
        const st = stateRef.current;
        if (st.observer) { st.observer.disconnect(); st.observer = null; }
        if (st.unfonts) { st.unfonts(); st.unfonts = null; }
        if (st.timer) { window.clearTimeout(st.timer); st.timer = null; }
        if (st.frame) { cancelAnimationFrame(st.frame); st.frame = null; }
        st.node = node;
        if (!node || typeof window === "undefined" || typeof ResizeObserver === "undefined") return;
        const measure = () => {
            st.timer = null;
            if (st.node !== node || !node.isConnected) return;
            const target = node.querySelector(".ps-line") || node;
            const cs = window.getComputedStyle(target);
            const probe = document.createElement("span");
            probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;";
            probe.style.fontFamily = cs.fontFamily;
            probe.style.fontSize = cs.fontSize;
            probe.style.fontWeight = cs.fontWeight;
            probe.style.letterSpacing = cs.letterSpacing;
            probe.textContent = "0".repeat(100);
            node.appendChild(probe);
            const charWidth = (probe.getBoundingClientRect().width / 100) || 0;
            probe.remove();
            if (!(charWidth > 0)) return;
            const panelStyle = window.getComputedStyle(node);
            const contentPx = node.clientWidth
                - (parseFloat(panelStyle.paddingLeft) || 0)
                - (parseFloat(panelStyle.paddingRight) || 0);
            // A collapsed/hidden pane measures ~0; keep the last good value.
            if (!(contentPx > 50)) return;
            const next = Math.max(20, Math.floor(contentPx / charWidth) - slack);
            setCols((current) => (current === next ? current : next));
        };
        const schedule = () => {
            if (st.timer) window.clearTimeout(st.timer);
            st.timer = window.setTimeout(measure, debounceMs);
        };
        st.frame = requestAnimationFrame(measure);
        st.unfonts = onWebFontsLoaded(schedule);
        st.observer = new ResizeObserver(schedule);
        // content-box: a classic (non-overlay) vertical scrollbar appearing
        // shrinks the content box without touching the border box — observe
        // the box that actually bounds the text.
        try {
            st.observer.observe(node, { box: "content-box" });
        } catch {
            st.observer.observe(node);
        }
    }, [slack, debounceMs]);
    return [cols, attachRef];
}

function normalizeLines(lines) {
    const normalized = [];

    const decodeEscapedNewlines = (value) => {
        const text = String(value || "");
        if (!text.includes("\\n") || text.includes("\n")) return text;
        return text.replace(/\\n/g, "\n");
    };

    for (const line of lines || []) {
        if (line?.kind === "chatCall" || line?.callPreview !== undefined) {
            // A disclosure is one keyed record, even when its preview contains
            // escaped newlines. Splitting it duplicates callKey and leaves
            // orphaned React nodes behind when the session is replaced.
            normalized.push(line);
            continue;
        }
        if (line?.kind === "assistantPreview" || line?.kind === "nativeTasks") {
            // Preserve selector-cache identity so another stream's ticks don't
            // rerender every completed response or recreate its scroll observer.
            normalized.push(line);
            continue;
        }
        if (line?.kind === "markup") {
            // Markup lines carry preformatted art (splash screens). Tag them
            // so the chat renderer keeps each line intact: the pane's
            // pre-wrap/overflow-wrap rules would rewrap wide art lines at
            // arbitrary points and scramble the image. When a splashAlt is
            // present, emit BOTH variants tagged by name — CSS shows exactly
            // one based on the real device viewport, which beats character
            // metrics at deciding what actually fits.
            const variants = line.splashAlt
                ? [{ text: line.value, variant: "desktop" }, { text: line.splashAlt, variant: "mobile" }]
                : [{ text: line.value, variant: null }];
            for (const v of variants) {
                for (const parsedLine of parseTerminalMarkupRuns(v.text || "")) {
                    normalized.push({ kind: "runs", runs: parsedLine, preserve: true, splashVariant: v.variant });
                }
            }
            continue;
        }
        // Sentinel kinds preserved as-is so parseStructuredChatBlocks can
        // recognize and render them (e.g. markdownTable → HTML <table>,
        // cardStart/cardEnd → styled card with structured body,
        // imageAttachments → authenticated thumbnail strip).
        if (line?.kind === "codeFence" || line?.kind === "markdownTable" || line?.kind === "cardStart" || line?.kind === "cardEnd" || line?.kind === "imageAttachments"
            || line?.kind === "turnControl" || line?.kind === "groupStart" || line?.kind === "groupEnd") {
            normalized.push(line);
            continue;
        }
        if (line?.kind === "runs") {
            const runs = Array.isArray(line.runs) ? line.runs : [];
            if (runs.length === 1) {
                const onlyRun = runs[0] || {};
                const decodedText = decodeEscapedNewlines(onlyRun.text || "");
                if (decodedText.includes("\n")) {
                    const fragments = decodedText.split("\n");
                    for (const fragment of fragments) {
                        normalized.push({
                            kind: "runs",
                            runs: [{ ...onlyRun, text: fragment }],
                        });
                    }
                    continue;
                }
                normalized.push({ kind: "runs", runs: [{ ...onlyRun, text: decodedText }] });
                continue;
            }
            normalized.push({
                kind: "runs",
                runs: runs.map((run) => ({
                    ...run,
                    text: decodeEscapedNewlines(run?.text || ""),
                })),
            });
            continue;
        }
        if (Array.isArray(line)) {
            normalized.push({ kind: "runs", runs: line });
            continue;
        }
        if (line && typeof line === "object" && typeof line.text === "string") {
            const decodedText = decodeEscapedNewlines(line.text);
            if (decodedText.includes("\n")) {
                const fragments = decodedText.split("\n");
                for (const fragment of fragments) {
                    normalized.push({ kind: "text", ...line, text: fragment });
                }
                continue;
            }
            normalized.push({ kind: "text", ...line, text: decodedText });
            continue;
        }
        normalized.push({ kind: "text", ...line });
    }
    return normalized;
}

function resolveColor(theme, token) {
    if (!token) return undefined;
    return theme?.palette?.[token] || theme?.terminal?.[token] || theme?.page?.[token] || token;
}

function runsToText(runs = []) {
    return runs.map((run) => String(run?.text || "")).join("");
}

function flattenTitleText(title) {
    if (Array.isArray(title)) return runsToText(title);
    return String(title || "");
}

function compactTitleRuns(title, maxWidth = 40) {
    if (!Array.isArray(title)) {
        const text = String(title || "");
        return [{ text: text.length > maxWidth ? `${text.slice(0, maxWidth - 1)}…` : text, color: "white", bold: true }];
    }
    const compactRuns = [];
    // Gray runs are dropped on tight widths as decoration (ids, badges) —
    // EXCEPT pure separators (" · "). Dropping those fuses adjacent values:
    // "running · gpt-5.4 · ctx 33%" became "runninggpt-5.4ctx…".
    const isSeparator = (run) => /^[\s·—-]+$/.test(String(run?.text || ""));
    let remaining = Math.max(8, maxWidth);
    for (const run of title) {
        // OF-S2-5: the "Has Workflows" mark is a glyph, not text: it stays on a tight title too.
        if (run?.role === "workflowOwner") { compactRuns.push(run); continue; }
        if (remaining <= 0) break;
        const color = run?.color;
        if (color === "gray" && compactRuns.length > 0 && !isSeparator(run)) continue;
        const text = String(run?.text || "");
        if (!text) continue;
        // Don't start a separator we can't follow with content.
        if (isSeparator(run) && remaining < text.length + 2) break;
        const chunk = text.length > remaining && remaining > 1
            ? `${text.slice(0, remaining - 1)}…`
            : text.slice(0, remaining);
        if (!chunk) continue;
        compactRuns.push({ ...run, text: chunk });
        remaining -= chunk.length;
    }
    // Never end on a dangling separator.
    while (compactRuns.length > 0 && isSeparator(compactRuns[compactRuns.length - 1])) {
        compactRuns.pop();
    }
    return compactRuns.length > 0 ? compactRuns : title;
}

function applyTouchScale(enabled) {
    if (typeof document === "undefined") return;
    // One attribute, one CSS block. Everything the scale touches — type ramp,
    // control padding, hit targets — is already expressed as a custom property
    // or a class the stylesheet owns, so this needs no per-component wiring.
    if (enabled) document.documentElement.dataset.psTouch = "1";
    else delete document.documentElement.dataset.psTouch;
}

function applyDocumentTheme(themeId, codeFont) {
    const theme = getTheme(themeId);
    if (!theme || typeof document === "undefined") return;
    const root = document.documentElement;
    root.dataset.psMono = resolveCodeFont(codeFont, theme);
    root.style.setProperty("--ps-page-background", theme.page.background);
    root.style.setProperty("--ps-page-foreground", theme.page.foreground);
    root.style.setProperty("--ps-surface", theme.palette.surface);
    root.style.setProperty("--ps-background", theme.palette.background);
    root.style.setProperty("--ps-foreground", theme.palette.foreground);
    root.style.setProperty("--ps-muted", theme.palette.gray);
    root.style.setProperty("--ps-border", theme.palette.border || theme.palette.gray);
    // UX2D-F7: a form control's edge, 3:1 against the background and the panel (themeControlBorder).
    root.style.setProperty("--ps-control-border", themeControlBorder(theme) || theme.palette.border || theme.palette.gray);
    root.style.setProperty("--ps-selection-background", theme.palette.selectionBackground);
    root.style.setProperty("--ps-selection-foreground", theme.palette.selectionForeground);
    root.style.setProperty("--ps-highlight-background", theme.palette.activeHighlightBackground);
    root.style.setProperty("--ps-highlight-foreground", theme.palette.activeHighlightForeground);
    root.style.setProperty("--ps-modal-backdrop", theme.page.modalBackdrop);
    root.style.setProperty("--ps-modal-background", theme.page.modalBackground);
    root.style.setProperty("--ps-modal-border", theme.page.modalBorder);
    root.style.setProperty("--ps-modal-foreground", theme.page.modalForeground);
    root.style.setProperty("--ps-modal-muted", theme.page.modalMuted);
    root.style.setProperty("--ps-modal-selected-background", theme.page.modalSelectedBackground);
    root.style.setProperty("--ps-modal-selected-border", theme.page.modalSelectedBorder);
    root.style.setProperty("--ps-modal-selected-foreground", theme.page.modalSelectedForeground);
    // Semantic status colours, from the SAME palette the terminal rows read
    // through resolveColor(). The stylesheet already referenced these names in
    // a dozen rules; nothing published them, so those rules either fell back to
    // a hardcoded GitHub hex in every theme or were invalid and did nothing.
    root.style.setProperty("--ps-accent", theme.palette.cyan);
    root.style.setProperty("--ps-success", theme.palette.green);
    root.style.setProperty("--ps-warning", theme.palette.yellow);
    root.style.setProperty("--ps-danger", theme.palette.red);
    // Text colours for code and files (the Workspace tab): the theme's own,
    // each one readable on the panel (themeCodeColors checks 4.5:1).
    const code = themeCodeColors(theme);
    root.style.setProperty("--ps-code-keyword", code.keyword);
    root.style.setProperty("--ps-code-string", code.string);
    root.style.setProperty("--ps-code-number", code.number);
    root.style.setProperty("--ps-code-function", code.function);
    root.style.setProperty("--ps-code-type", code.type);
    root.style.setProperty("--ps-code-property", code.property);
    root.style.setProperty("--ps-code-variable", code.variable);
    root.style.setProperty("--ps-code-comment", code.comment);
    root.style.setProperty("--ps-code-heading", code.heading);
    root.style.setProperty("--ps-code-link", code.link);
    root.style.setProperty("--ps-code-invalid", code.invalid);
    root.style.setProperty("--ps-code-inserted", code.inserted);
    root.style.setProperty("--ps-code-deleted", code.deleted);
    // OF-S2-8: the Workflow viewer's colours, each seen on what it is drawn on in this theme (themeWorkflowColors).
    const workflow = themeWorkflowColors(theme);
    for (const name of WORKFLOW_COLOR_NAMES) {
        if (workflow[name]) root.style.setProperty(`--ps-wf-${name}`, workflow[name]);
        else root.style.removeProperty(`--ps-wf-${name}`);
    }
    // UX test 2026-11-30: the Workflow viewer's selects draw their native parts (WebKit's open list, a phone's) in the
    // theme's light or dark.
    root.style.setProperty("--wf-color-scheme", isThemeLight(theme) ? "light" : "dark");
    // Every other select's native parts follow the pane its controls sit on, not the page (win95's page is teal).
    root.style.setProperty("--ps-control-scheme", isThemeSurfaceLight(theme) ? "light" : "dark");
    // Expose the theme id so a theme can carry CHROME, not just colours. Win95
    // is defined by its bevels — raised faces, inset wells, square corners —
    // and none of that is expressible as a palette entry.
    root.dataset.psTheme = theme.id;
}

function useMeasuredViewport(ref, suspended = false) {
    const [viewport, setViewport] = React.useState({ width: 0, height: 0 });
    // The measured element can be replaced: the Admin Console swaps the whole
    // workspace out and back in. Follow ref.current, or the observer stays on
    // the removed node and these numbers go stale until a reload.
    const [element, setElement] = React.useState(null);
    React.useLayoutEffect(() => {
        if (ref.current !== element) setElement(ref.current);
    });

    React.useLayoutEffect(() => {
        if (suspended) return undefined;
        if (!element) return undefined;

        const update = () => {
            setViewport({
                width: element.clientWidth,
                height: element.clientHeight,
            });
        };

        update();
        const observer = new ResizeObserver(update);
        observer.observe(element);
        window.addEventListener("resize", update);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", update);
        };
    }, [element, suspended]);

    return viewport;
}

function computeGridViewport(viewport) {
    const width = Math.max(320, viewport.width || window.innerWidth || 1280);
    const height = Math.max(320, viewport.height || window.innerHeight || 800);
    return {
        width: Math.max(40, Math.floor(width / GRID_CELL_WIDTH)),
        height: Math.max(18, Math.floor(height / GRID_CELL_HEIGHT)),
    };
}

export function getScrollDistanceToBottom(node) {
    if (!node) return 0;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    return Math.max(0, maxScroll - node.scrollTop);
}

export function isScrollViewportAtBottom(node) {
    return getScrollDistanceToBottom(node) <= SCROLL_BOTTOM_EPSILON_PX;
}

export function computeAnchoredScrollTop(
    node,
    scrollOffset,
    scrollMode,
    preservePausedStickyScroll = false,
) {
    if (!node) return 0;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    if (preservePausedStickyScroll) {
        return Math.max(0, Math.min(node.scrollTop, maxScroll));
    }
    const offsetPixels = Math.max(0, Number(scrollOffset) || 0) * SCROLL_ROW_HEIGHT;
    return scrollMode === "bottom"
        ? Math.max(0, maxScroll - offsetPixels)
        : Math.min(maxScroll, offsetPixels);
}

const SCROLL_ANCHOR_LEAF_SELECTOR = ".ps-line, .ps-chat-card-line, .ps-md-code-block, .ps-chat-table tbody tr, .ps-system-notice-summary";

function scrollAnchorDirectKey(child) {
    if (!child || child.nodeType !== 1) return "";
    if (child.dataset?.scrollKey) return `sk:${child.dataset.scrollKey}`;
    if (child.dataset?.clientMessageId) return `msg:${child.dataset.clientMessageId}`;
    if (child.dataset?.taskGroup) return `sk:native:${child.dataset.taskGroup}`;
    return "";
}

function scrollAnchorChildKey(child) {
    const direct = scrollAnchorDirectKey(child);
    if (direct) return direct;
    if (!child || child.nodeType !== 1) return "";
    const text = String(child.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    return `txt:${text.slice(0, 120)}`;
}

function firstVisibleIndexByRect(elements, thresholdY) {
    let low = 0;
    let high = elements.length - 1;
    let found = -1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        const rect = elements[mid].getBoundingClientRect();
        if (rect.bottom > thresholdY) {
            found = mid;
            high = mid - 1;
        } else {
            low = mid + 1;
        }
    }
    return found;
}

function hasClass(el, name) {
    if (!el) return false;
    if (el.classList?.contains) return el.classList.contains(name);
    return typeof el.className === "string" && el.className.split(/\s+/).includes(name);
}

function isCollapsibleOrNestedScroller(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "").toUpperCase();
    // Finalized answers render in a non-collapsible <details class="... is-final">
    // whose viewport is unclipped flow; every other <details> (activity runs,
    // native tasks, tool calls, saved Agent updates) resets closed on remount.
    if (tag === "DETAILS" && !hasClass(el, "is-final")) return true;
    if (
        hasClass(el, "ps-activity-run-viewport")
        || hasClass(el, "ps-native-task-calls")
        || hasClass(el, "ps-system-notice-body")
    ) {
        return true;
    }
    if (hasClass(el, "ps-assistant-preview-viewport") && !hasClass(el.parentElement, "is-final")) {
        return true;
    }
    return false;
}

function scrollAnchorLeaves(blockEl) {
    if (!blockEl || typeof blockEl.querySelectorAll !== "function") return [];
    // Collapsible top-level blocks (activity runs, non-final previews, native
    // task groups) reset their disclosure state and inner scroll position on
    // remount; keep the anchor on the outer block itself.
    if (isCollapsibleOrNestedScroller(blockEl)) return [];
    const list = blockEl.querySelectorAll(SCROLL_ANCHOR_LEAF_SELECTOR);
    if (!list || list.length === 0) return [];
    const safe = [];
    for (const leaf of list) {
        let unsafe = false;
        for (let cur = leaf; cur && cur !== blockEl; cur = cur.parentElement) {
            if (isCollapsibleOrNestedScroller(cur)) {
                unsafe = true;
                break;
            }
        }
        if (!unsafe) safe.push(leaf);
    }
    return safe;
}

function isRenderedAnchorTarget(el, rect) {
    if (!el || !rect || rect.height <= 0) return false;
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
    return true;
}

export function captureScrollAnchor(node) {
    if (!node) return null;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    if (maxScroll <= 0) return null;
    const nodeTop = node.getBoundingClientRect().top;
    const thresholdY = nodeTop + 6;
    const children = Array.from(node.children || []);
    const startIdx = firstVisibleIndexByRect(children, thresholdY);
    let anchorEl = null;
    let anchorKey = "";
    let anchorIdx = -1;
    if (startIdx >= 0) {
        for (let i = startIdx; i < children.length; i += 1) {
            const child = children[i];
            const rect = child.getBoundingClientRect();
            if (!isRenderedAnchorTarget(child, rect) || rect.bottom <= thresholdY) continue;
            const key = scrollAnchorChildKey(child);
            if (!key) continue;
            anchorEl = child;
            anchorKey = key;
            anchorIdx = i;
            break;
        }
    }
    if (!anchorEl) {
        return {
            key: "",
            occurrence: 0,
            leafIndex: -1,
            offsetPx: 0,
            ratio: 0,
            blockOffsetPx: 0,
            blockRatio: 0,
            scrollTop: Math.round(node.scrollTop),
        };
    }
    let occurrence = 0;
    const directKey = scrollAnchorDirectKey(anchorEl);
    if (directKey) {
        for (let i = 0; i < anchorIdx; i += 1) {
            if (scrollAnchorDirectKey(children[i]) === directKey) occurrence += 1;
        }
    } else {
        for (let i = 0; i < anchorIdx; i += 1) {
            if (scrollAnchorChildKey(children[i]) === anchorKey) occurrence += 1;
        }
    }
    const blockRect = anchorEl.getBoundingClientRect();
    const blockOffsetPx = Math.round(blockRect.top - nodeTop);
    const blockRatio = blockOffsetPx < 0 && blockRect.height > 0
        ? Math.max(0, Math.min(1, Math.round(((-blockOffsetPx) / blockRect.height) * 1000) / 1000))
        : 0;
    let targetEl = anchorEl;
    let targetRect = blockRect;
    let leafIndex = -1;
    const leaves = scrollAnchorLeaves(anchorEl);
    if (leaves.length > 1) {
        const leafStart = firstVisibleIndexByRect(leaves, thresholdY);
        if (leafStart >= 0) {
            for (let i = leafStart; i < leaves.length; i += 1) {
                const rect = leaves[i].getBoundingClientRect();
                if (isRenderedAnchorTarget(leaves[i], rect) && rect.bottom > thresholdY) {
                    targetEl = leaves[i];
                    targetRect = rect;
                    leafIndex = i;
                    break;
                }
            }
        }
    }
    const offsetPx = targetEl === anchorEl ? blockOffsetPx : Math.round(targetRect.top - nodeTop);
    const ratio = targetEl === anchorEl
        ? blockRatio
        : (offsetPx < 0 && targetRect.height > 0
            ? Math.max(0, Math.min(1, Math.round(((-offsetPx) / targetRect.height) * 1000) / 1000))
            : 0);
    return {
        key: anchorKey,
        occurrence,
        leafIndex,
        offsetPx,
        ratio,
        blockOffsetPx,
        blockRatio,
        scrollTop: Math.round(node.scrollTop),
    };
}

export function resolveAnchoredScrollTop(node, anchor, scrollOffset, scrollMode) {
    if (!node) return 0;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    if (scrollMode === "bottom") {
        const offsetPixels = Math.max(0, Number(scrollOffset) || 0) * SCROLL_ROW_HEIGHT;
        return Math.max(0, maxScroll - offsetPixels);
    }
    if (anchor && typeof anchor === "object") {
        if (anchor.key) {
            const children = Array.from(node.children || []);
            const isDirect = anchor.key.startsWith("sk:") || anchor.key.startsWith("msg:");
            const targetOccurrence = anchor.occurrence || 0;
            let matchedEl = null;
            let seen = 0;
            for (const child of children) {
                const key = isDirect ? scrollAnchorDirectKey(child) : scrollAnchorChildKey(child);
                if (key !== anchor.key) continue;
                if (seen === targetOccurrence) {
                    matchedEl = child;
                    break;
                }
                seen += 1;
            }
            if (matchedEl) {
                const nodeTop = node.getBoundingClientRect().top;
                let targetEl = null;
                let targetRect = null;
                let offsetPx = 0;
                let ratio = 0;
                if (Number.isInteger(anchor.leafIndex) && anchor.leafIndex >= 0) {
                    const leaves = scrollAnchorLeaves(matchedEl);
                    const candidate = leaves[anchor.leafIndex];
                    const candidateRect = candidate?.getBoundingClientRect();
                    if (isRenderedAnchorTarget(candidate, candidateRect)) {
                        targetEl = candidate;
                        targetRect = candidateRect;
                        offsetPx = Number(anchor.offsetPx) || 0;
                        ratio = Number(anchor.ratio) || 0;
                    }
                }
                if (!targetEl) {
                    const blockRect = matchedEl.getBoundingClientRect();
                    if (isRenderedAnchorTarget(matchedEl, blockRect)) {
                        targetEl = matchedEl;
                        targetRect = blockRect;
                        offsetPx = Number.isFinite(Number(anchor.blockOffsetPx))
                            ? Number(anchor.blockOffsetPx)
                            : (Number(anchor.offsetPx) || 0);
                        ratio = Number.isFinite(Number(anchor.blockRatio))
                            ? Number(anchor.blockRatio)
                            : 0;
                    }
                }
                if (targetEl && targetRect) {
                    const desiredTopOffset = offsetPx < 0 && ratio > 0 && targetRect.height > 0
                        ? -Math.round(ratio * targetRect.height)
                        : offsetPx;
                    const delta = (targetRect.top - nodeTop) - desiredTopOffset;
                    return Math.max(0, Math.min(maxScroll, node.scrollTop + delta));
                }
            }
        }
        if (Number.isFinite(Number(anchor.scrollTop))) {
            return Math.max(0, Math.min(maxScroll, Number(anchor.scrollTop)));
        }
    }
    return computeAnchoredScrollTop(node, scrollOffset, scrollMode, false);
}

function scrollLineIdentity(line) {
    if (!line) return "";
    if (line.key && line.type) return String(line.key);
    if (line.kind === "runs") return line.runs?.map((run) => run?.text || "").join("") || "";
    if (line.kind === "assistantPreview") return `assistant:${line.previewKey || line.messageId || line.id || ""}`;
    return `${line.kind || "text"}:${line.text || line.value || line.id || ""}`;
}

function scrollBoundaryIdentity(lines, fromEnd = false) {
    const boundary = fromEnd ? lines.slice(-8) : lines.slice(0, 8);
    return boundary.map(scrollLineIdentity).join("\u241e");
}

// History loading belongs to the outer transcript. Let a tool result, activity
// log or agent update consume the gesture first when it still has room.
function nestedViewportCanScroll(viewport, target, deltaY) {
    if (!deltaY) return false;
    for (let node = target?.nodeType === 1 ? target : target?.parentElement;
        node && node !== viewport; node = node.parentElement) {
        const maxScroll = node.scrollHeight - node.clientHeight;
        if (maxScroll <= 1 || !/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) continue;
        if (deltaY < 0 ? node.scrollTop > 1 : node.scrollTop < maxScroll - 1) return true;
    }
    return false;
}

function useScrollSync(ref, lines, scrollOffset, scrollMode, paneKey, controller, {
    stickyBottom = false,
    historyPullEnabled = false,
    historySessionId = null,
    // Changes when content after the lines (a scroll tail) changes, so a
    // reader at the bottom follows it as it follows new lines.
    tailRevision = "",
    preNormalized = false,
} = {}) {
    const normalizedLines = React.useMemo(
        () => (preNormalized ? (lines || []) : normalizeLines(lines)),
        [lines, preNormalized],
    );
    // Programmatic scrollTop assignments fire a 'scroll' event that would
    // otherwise call onScroll → dispatch ui/scroll → clobber the user's
    // offset (especially when content briefly shrinks during a refresh
    // and clamps nextScrollTop downward). The flag tells onScroll to
    // ignore the matching scroll event after we set scrollTop ourselves.
    const programmaticScrollRef = React.useRef(null);
    // Start unsynced (null) so a freshly mounted pane restores its saved
    // scroll position/anchor instead of treating the fresh DOM's scrollTop=0
    // as a paused position to preserve.
    const previousViewportStateRef = React.useRef(null);
    const previousContentRef = React.useRef(null);
    const pendingMountAnchorRef = React.useRef(null);
    const mountedSessionIdRef = React.useRef(historySessionId);
    mountedSessionIdRef.current = historySessionId;
    const historyScrollRef = React.useRef(null);
    React.useEffect(() => () => { historyScrollRef.current = null; }, []);
    React.useLayoutEffect(() => () => {
        const node = ref.current;
        const sessionId = mountedSessionIdRef.current || controller.getState().sessions.activeSessionId;
        if (!node || paneKey !== "chat" || !stickyBottom || !sessionId || pendingMountAnchorRef.current) return;
        if (node.dataset?.sessionId && node.dataset.sessionId !== sessionId) return;
        if (controller.getState().ui.followBottom?.chat !== false) return;
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        if (maxScroll <= 0 || isScrollViewportAtBottom(node)) return;
        const anchor = captureScrollAnchor(node);
        if (anchor) controller.setChatScrollAnchor?.(sessionId, anchor);
    }, [controller, paneKey, ref, stickyBottom]);
    const [topPullDistance, setTopPullDistance] = React.useState(0);
    const [loadingHistorySessionId, setLoadingHistorySessionId] = React.useState(null);
    React.useEffect(() => { setTopPullDistance(0); }, [historySessionId]);
    // Touch scrolling relies on native momentum for speed: a hard flick keeps
    // scrolling long after the finger lifts. Re-asserting scrollTop from state
    // on every render (live events, status updates) kills that momentum at the
    // first re-render, so flicks degrade to slow drags. While a touch gesture
    // or its momentum is in flight, the DOM is the source of truth and state
    // echoes of our own scroll dispatches must not snap the pane back.
    const userScrollRef = React.useRef({ touching: false, lastUserScrollAt: 0, lastDispatchedOffset: null });
    const viewportSizeRef = React.useRef({ width: null, height: null });
    const [viewportRevision, setViewportRevision] = React.useState(0);

    React.useLayoutEffect(() => {
        const node = ref.current;
        if (!node || typeof ResizeObserver === "undefined") return;
        viewportSizeRef.current = { width: node.clientWidth, height: node.clientHeight, contentHeight: node.scrollHeight };
        const observer = new ResizeObserver(() => {
            const next = { width: node.clientWidth, height: node.clientHeight, contentHeight: node.scrollHeight };
            const previous = viewportSizeRef.current;
            if (next.width === previous.width && next.height === previous.height
                && next.contentHeight === previous.contentHeight) return;
            viewportSizeRef.current = next;
            setViewportRevision((revision) => revision + 1);
        });
        observer.observe(node);
        const observed = new Set();
        const observeContent = () => {
            for (const child of observed) {
                if (child.parentElement !== node) { observer.unobserve(child); observed.delete(child); }
            }
            for (const child of node.children) {
                if (!observed.has(child)) { observer.observe(child); observed.add(child); }
            }
        };
        observeContent();
        const mutations = new MutationObserver(observeContent);
        mutations.observe(node, { childList: true });
        return () => { mutations.disconnect(); observer.disconnect(); };
    }, [ref]);

    React.useLayoutEffect(() => {
        const node = ref.current;
        if (!node) return;
        const previousViewportState = previousViewportStateRef.current;
        const firstLine = scrollBoundaryIdentity(normalizedLines);
        const lastLine = scrollBoundaryIdentity(normalizedLines, true);
        const previousContent = previousContentRef.current;
        let historyScroll = historyScrollRef.current;
        const activeSessionId = historySessionId || controller.getState().sessions.activeSessionId;
        if (historyScroll && historyScroll.sessionId !== activeSessionId) {
            historyScrollRef.current = null;
            historyScroll = null;
        }
        if (pendingMountAnchorRef.current && pendingMountAnchorRef.current.sessionId !== activeSessionId) {
            pendingMountAnchorRef.current = null;
        }
        const oldestSeq = controller.getState().history.bySessionId.get(activeSessionId)?.events?.[0]?.seq;
        const pageArrived = historyScroll && !historyScroll.applied && oldestSeq < historyScroll.oldestSeq;
        let pageScrollTop = null;
        if (pageArrived) {
            // Measure the same visible block, not the total transcript height:
            // live content can also grow at the bottom while a page is loading.
            const anchor = historyScroll.anchor;
            const element = anchor?.element.isConnected && anchor.element.textContent === anchor.text
                ? anchor.element
                : [...node.children].find(child => child.textContent === anchor?.text);
            const delta = element
                ? element.getBoundingClientRect().top - anchor.top
                : node.scrollHeight - historyScroll.height;
            pageScrollTop = Math.max(0, Math.min(node.scrollHeight - node.clientHeight,
                node.scrollTop + delta - SCROLL_ROW_HEIGHT));
            historyScroll.applied = true;
            historyScroll.target = pageScrollTop;
            historyScroll.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
            // The gesture gap counts from when the person could see the new
            // page. Laying out and painting a page of messages can take longer
            // than the gap on a slow phone; without this, the fling still in
            // progress would count as a new scroll once the paint finished and
            // throw the reader to the top of the inserted page.
            const settling = historyScroll;
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
                if (historyScrollRef.current === settling) settling.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
            }));
        }
        const interaction = userScrollRef.current;
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const interacting = interaction.touching
            || (now - (interaction.lastUserScrollAt || 0)) < TOUCH_MOMENTUM_GRACE_MS;
        const isEchoOffset = interaction.lastDispatchedOffset != null
            && Math.abs((Number(scrollOffset) || 0) - interaction.lastDispatchedOffset) < 2;
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        const savedChatAnchor = paneKey === "chat" && stickyBottom && activeSessionId
            ? controller.getChatScrollAnchor?.(activeSessionId) || null
            : null;
        const sameSession = previousViewportState != null
            && previousViewportState.sessionId === activeSessionId;
        const widthChanged = previousContent != null
            && Number.isFinite(previousContent.clientWidth)
            && Math.abs(node.clientWidth - previousContent.clientWidth) > 1;
        // Wait for scrollable content before finalizing an initial paused
        // restore so an empty loading frame does not lock scrollTop at 0.
        if (
            previousViewportState === null
            && stickyBottom
            && scrollMode === "top"
            && maxScroll <= 0
            && (savedChatAnchor != null || (Number(scrollOffset) || 0) > 0)
        ) {
            previousContentRef.current = { firstLine, lastLine, scrollHeight: node.scrollHeight, clientWidth: node.clientWidth };
            return;
        }
        const restorePendingAnchor = Boolean(
            pendingMountAnchorRef.current
            && pendingMountAnchorRef.current.sessionId === activeSessionId
            && stickyBottom
            && scrollMode === "top"
            && !interacting
            && maxScroll > 0,
        );
        const restoreInitialPaused = Boolean(
            previousViewportState === null
            && stickyBottom
            && scrollMode === "top"
            && maxScroll > 0
            && (savedChatAnchor != null || (Number(scrollOffset) || 0) > 0),
        );
        const restoreOnSessionSwitch = Boolean(
            previousViewportState !== null
            && !sameSession
            && stickyBottom
            && scrollMode === "top"
            && maxScroll > 0
            && savedChatAnchor != null,
        );
        const restoreOnWidthResize = Boolean(
            sameSession
            && widthChanged
            && stickyBottom
            && scrollMode === "top"
            && !interaction.touching
            && maxScroll > 0
            && savedChatAnchor != null,
        );
        const useAnchorRestore = restoreInitialPaused || restorePendingAnchor || restoreOnSessionSwitch || restoreOnWidthResize;
        const preservePausedStickyScroll = stickyBottom
            && scrollMode === "top"
            && sameSession
            && previousViewportState?.scrollMode === "top"
            && previousViewportState?.scrollOffset === scrollOffset
            && !useAnchorRestore;
        // A backward page inserts DOM above the reader. Top-anchored paused
        // state normally preserves scrollTop, which would push the same visible
        // message down by the inserted height. Compensate with the measured DOM
        // height delta. Appended live text keeps the old scrollTop unchanged.
        const prependedWhilePaused = !historyScroll && !useAnchorRestore && stickyBottom
            && previousContent?.lastLine === lastLine
            && previousContent?.firstLine !== firstLine
            && node.scrollHeight > previousContent.scrollHeight
            && (preservePausedStickyScroll || node.scrollTop <= PROGRAMMATIC_SCROLL_TOLERANCE_PX);
        if (
            !pageArrived && !prependedWhilePaused && !useAnchorRestore
            && interacting
            && !(stickyBottom && scrollMode === "bottom" && !interaction.touching
                && previousContent && previousContent.scrollHeight !== node.scrollHeight)
            && sameSession
            && scrollMode === previousViewportState?.scrollMode
            && (scrollOffset === previousViewportState?.scrollOffset || isEchoOffset)
        ) {
            previousViewportStateRef.current = { sessionId: activeSessionId, scrollMode, scrollOffset };
            previousContentRef.current = { firstLine, lastLine, scrollHeight: node.scrollHeight, clientWidth: node.clientWidth };
            return;
        }
        const activeAnchor = restorePendingAnchor
            ? pendingMountAnchorRef.current.anchor
            : savedChatAnchor;
        const nextScrollTop = pageArrived ? pageScrollTop : prependedWhilePaused
            ? Math.max(0, Math.min(
                node.scrollTop + (node.scrollHeight - previousContent.scrollHeight),
                maxScroll,
            ))
            : useAnchorRestore
                ? resolveAnchoredScrollTop(node, activeAnchor, scrollOffset, scrollMode)
                : computeAnchoredScrollTop(node, scrollOffset, scrollMode, preservePausedStickyScroll);
        if (Math.abs(node.scrollTop - nextScrollTop) > PROGRAMMATIC_SCROLL_TOLERANCE_PX) {
            const pendingProgrammaticScroll = { target: nextScrollTop };
            programmaticScrollRef.current = pendingProgrammaticScroll;
            node.scrollTop = nextScrollTop;
            // Clear on the next frame — the scroll event from the assignment
            // above is queued synchronously and handled in the same task.
            window.requestAnimationFrame(() => {
                if (programmaticScrollRef.current === pendingProgrammaticScroll) {
                    programmaticScrollRef.current = null;
                }
            });
            // A keyboard or programmatic paused scroll (Home, PageUp, j/k)
            // suppresses onScroll; recapture the fresh DOM anchor so a later
            // width resize or session switch stays on the new position.
            if (
                paneKey === "chat"
                && stickyBottom
                && activeSessionId
                && scrollMode === "top"
                && !useAnchorRestore
                && !pageArrived
                && !prependedWhilePaused
                && !preservePausedStickyScroll
                && maxScroll > 0
                && !isScrollViewportAtBottom(node)
            ) {
                const freshAnchor = captureScrollAnchor(node);
                if (freshAnchor) controller.setChatScrollAnchor?.(activeSessionId, freshAnchor);
            }
        }
        if ((restoreInitialPaused || restoreOnSessionSwitch) && savedChatAnchor && !pendingMountAnchorRef.current) {
            // Re-apply the same anchor if measured column width settles on the
            // next paint after mount; any user scroll/touch clears it at once.
            const settling = { sessionId: activeSessionId, anchor: savedChatAnchor };
            pendingMountAnchorRef.current = settling;
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
                if (pendingMountAnchorRef.current === settling) {
                    pendingMountAnchorRef.current = null;
                }
            }));
        }
        if ((pageArrived || prependedWhilePaused || restoreOnWidthResize) && paneKey && typeof controller.updatePaneScrollFromViewport === "function") {
            // The measured DOM compensation above is the new durable paused
            // position. Persist it too: otherwise switching sessions and back
            // reapplies the pre-page offset and moves the reader by the full
            // height of the newly inserted history.
            const rowOffset = Math.max(0, nextScrollTop) / SCROLL_ROW_HEIGHT;
            userScrollRef.current.lastDispatchedOffset = rowOffset;
            controller.updatePaneScrollFromViewport(paneKey, rowOffset, { atBottom: false });
            if ((pageArrived || prependedWhilePaused) && paneKey === "chat" && activeSessionId) {
                const updatedAnchor = captureScrollAnchor(node);
                if (updatedAnchor) controller.setChatScrollAnchor?.(activeSessionId, updatedAnchor);
            }
        }
        previousViewportStateRef.current = {
            sessionId: activeSessionId,
            scrollMode,
            scrollOffset,
        };
        previousContentRef.current = { firstLine, lastLine, scrollHeight: node.scrollHeight, clientWidth: node.clientWidth };
    }, [normalizedLines, ref, scrollMode, scrollOffset, stickyBottom, viewportRevision, tailRevision, historySessionId, paneKey, controller]);

    const dispatchScrollOffset = useFrameCoalescedCallback((offset) => {
        controller.dispatch({ type: "ui/scroll", pane: paneKey, offset });
    });

    // Coalesce anchor capture to at most once per animation frame during
    // momentum scrolling so rapid scroll events never churn the store; the
    // unmount layout cleanup still captures synchronously before teardown.
    const scheduleChatAnchorCapture = useFrameCoalescedCallback((sessionId) => {
        const node = ref.current;
        if (!node || !sessionId || paneKey !== "chat" || !stickyBottom) return;
        if (node.dataset?.sessionId && node.dataset.sessionId !== sessionId) return;
        if (controller.getState().ui.followBottom?.chat !== false) return;
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        if (maxScroll <= 0 || isScrollViewportAtBottom(node)) return;
        const anchor = captureScrollAnchor(node);
        if (anchor) controller.setChatScrollAnchor?.(sessionId, anchor);
    });

    const onScroll = React.useCallback(() => {
        const node = ref.current;
        if (!node || !paneKey) return;
        const historyScroll = historyScrollRef.current;
        if (historyScroll?.applied && performance.now() <= historyScroll.releaseAt
            && node.scrollTop < historyScroll.target) {
            // Native touch momentum may continue without another touchmove.
            node.scrollTop = historyScroll.target;
            historyScroll.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
            return;
        }
        if (historyScroll?.applied && performance.now() > historyScroll.releaseAt) historyScrollRef.current = null;
        const pendingProgrammatic = programmaticScrollRef.current;
        if (pendingProgrammatic) {
            if (Math.abs(node.scrollTop - pendingProgrammatic.target) <= PROGRAMMATIC_SCROLL_TOLERANCE_PX) {
                return;
            }
            programmaticScrollRef.current = null;
        }
        userScrollRef.current.lastUserScrollAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        pendingMountAnchorRef.current = null;
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        // When the pane has no scrollable content (transient loading state
        // that briefly collapses the body to one line), the browser auto-
        // clamps scrollTop to 0 and fires a scroll event we did NOT trigger.
        // Writing that into state would clobber the user's saved offset.
        // Skip the dispatch — next render with real content will restore
        // the desired scroll position from preserved state.
        if (maxScroll <= 0) return;
        if (stickyBottom && typeof controller.updatePaneScrollFromViewport === "function") {
            const atBottom = isScrollViewportAtBottom(node);
            const rowOffset = Math.max(0, node.scrollTop) / SCROLL_ROW_HEIGHT;
            userScrollRef.current.lastDispatchedOffset = rowOffset;
            controller.updatePaneScrollFromViewport(
                paneKey,
                rowOffset,
                { atBottom },
            );
            if (paneKey === "chat") {
                const sessionId = mountedSessionIdRef.current || controller.getState().sessions.activeSessionId;
                if (sessionId) {
                    if (atBottom) controller.setChatScrollAnchor?.(sessionId, null);
                    else scheduleChatAnchorCapture(sessionId);
                }
            }
            // Pausing bottom-follow changes chat to top-anchored scroll state,
            // but reaching the DOM's actual top must still arm backward CMS
            // paging. Keep this next to the native measurement so the history
            // gate does not depend on which anchoring mode currently renders.
            if (paneKey === "chat" && node.scrollTop <= PROGRAMMATIC_SCROLL_TOLERANCE_PX) {
                controller.armChatTopHistoryLoad?.();
            }
            return;
        }

        const pixels = scrollMode === "bottom"
            ? Math.max(0, maxScroll - node.scrollTop)
            : Math.max(0, node.scrollTop);
        userScrollRef.current.lastDispatchedOffset = pixels / SCROLL_ROW_HEIGHT;
        // One dispatch per frame. A scroll gesture fires far more events than
        // the browser paints, and every dispatch notifies each subscriber —
        // the offset the user actually sees is the last one in the frame.
        dispatchScrollOffset(pixels / SCROLL_ROW_HEIGHT);
        if (paneKey === "chat" && scrollMode === "bottom" && node.scrollTop <= PROGRAMMATIC_SCROLL_TOLERANCE_PX) {
            controller.armChatTopHistoryLoad?.();
        }
    }, [controller, dispatchScrollOffset, paneKey, ref, scheduleChatAnchorCapture, scrollMode, stickyBottom]);

    const requestHistoryPage = React.useCallback(() => {
        const node = ref.current;
        const state = controller.getState();
        const sessionId = state.sessions.activeSessionId;
        if (!node || !sessionId || !historyPullEnabled || historyScrollRef.current) return;
        const top = node.getBoundingClientRect().top;
        const element = [...node.children].find(child => child.textContent?.trim() && child.getBoundingClientRect().bottom > top + 6);
        const pending = {
            sessionId, oldestSeq: state.history.bySessionId.get(sessionId)?.events?.[0]?.seq,
            height: node.scrollHeight, applied: false,
            anchor: element ? { element, text: element.textContent, top: element.getBoundingClientRect().top } : null,
        };
        historyScrollRef.current = pending;
        const load = controller.handleChatTopHistoryScrollIntent?.(
            (node.scrollHeight - node.clientHeight) / SCROLL_ROW_HEIGHT,
            { force: true, preserveDomAnchor: true,
                onLoadStarted: () => setLoadingHistorySessionId(sessionId) },
        );
        Promise.resolve(load).catch(() => {}).finally(() => {
            setLoadingHistorySessionId(current => current === sessionId ? null : current);
            if (historyScrollRef.current !== pending) return;
            const oldest = controller.getState().history.bySessionId.get(sessionId)?.events?.[0]?.seq;
            if (!(oldest < pending.oldestSeq)) historyScrollRef.current = null;
            else setViewportRevision(revision => revision + 1);
        });
    }, [controller, historyPullEnabled, ref]);

    const onWheel = React.useCallback((event) => {
        const node = ref.current;
        if (!node || paneKey !== "chat" || !event.deltaY || event.ctrlKey) return;
        if (nestedViewportCanScroll(node, event.target, event.deltaY)) return;
        const pending = historyScrollRef.current;
        if (pending && event.deltaY > 0) historyScrollRef.current = null;
        else if (pending) {
            if (!pending.applied || performance.now() <= pending.releaseAt) {
                pending.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
                event.preventDefault();
                return;
            }
            historyScrollRef.current = null;
        }
        if (event.deltaY >= 0) return;
        if (node.scrollTop > PROGRAMMATIC_SCROLL_TOLERANCE_PX) return;
        event.preventDefault();
        requestHistoryPage();
    }, [paneKey, ref, requestHistoryPage]);

    // Touch equivalent of the wheel-at-top gesture: touch devices never fire
    // wheel events, and once scrollTop sits at 0 a further swipe-down emits no
    // scroll events either — so mobile had no way to request older history.
    // A downward pull that starts while the pane is at (or near) the top fires
    // the same top-history intent, once per gesture.
    const touchPullRef = React.useRef({ startY: null, lastY: null, distance: 0 });
    const onTouchStart = React.useCallback((event) => {
        userScrollRef.current.touching = true;
        pendingMountAnchorRef.current = null;
        if (historyScrollRef.current?.applied) historyScrollRef.current = null;
        const node = ref.current;
        touchPullRef.current = {
            startY: event.touches?.length === 1 && historyPullEnabled && loadingHistorySessionId !== historySessionId
                && paneKey === "chat" && node?.scrollTop <= PROGRAMMATIC_SCROLL_TOLERANCE_PX
                ? event.touches?.[0]?.clientY ?? null : null,
            lastY: event.touches?.[0]?.clientY ?? null,
            distance: 0,
        };
    }, [historyPullEnabled, historySessionId, loadingHistorySessionId, paneKey, ref]);
    const onTouchEnd = React.useCallback(() => {
        userScrollRef.current.touching = false;
        // Momentum continues past the finger lift; onScroll keeps refreshing
        // lastUserScrollAt for as long as the glide emits scroll events.
        userScrollRef.current.lastUserScrollAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (historyScrollRef.current?.applied) {
            historyScrollRef.current.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
        }
        const distance = touchPullRef.current.distance;
        touchPullRef.current = { startY: null, lastY: null, distance: 0 };
        setTopPullDistance(0);
        if (distance >= TOUCH_TOP_PULL_THRESHOLD_PX
            && ref.current?.scrollTop <= PROGRAMMATIC_SCROLL_TOLERANCE_PX) requestHistoryPage();
    }, [ref, requestHistoryPage]);
    const onTouchCancel = React.useCallback(() => {
        userScrollRef.current.touching = false;
        touchPullRef.current = { startY: null, lastY: null, distance: 0 };
        setTopPullDistance(0);
    }, []);
    const onTouchMove = React.useCallback((event) => {
        const node = ref.current;
        const pull = touchPullRef.current;
        if (!node || paneKey !== "chat" || event.touches?.length !== 1) return;
        const y = event.touches[0].clientY;
        const deltaY = pull.lastY == null ? 0 : pull.lastY - y;
        pull.lastY = y;
        if (nestedViewportCanScroll(node, event.target, deltaY)) {
            // Movement within a box must not accumulate into a history pull.
            if (pull.startY != null) pull.startY = y;
            pull.distance = 0;
            setTopPullDistance(0);
            return;
        }
        if (historyScrollRef.current) {
            historyScrollRef.current.releaseAt = performance.now() + HISTORY_SCROLL_GESTURE_GAP_MS;
            event.preventDefault();
            return;
        }
        if (pull.startY == null) return;
        if (node.scrollTop > PROGRAMMATIC_SCROLL_TOLERANCE_PX) return;
        pull.distance = Math.min(TOUCH_TOP_PULL_MAX_PX, Math.max(0, y - pull.startY));
        setTopPullDistance(pull.distance);
        if (pull.distance > 0) event.preventDefault();
    }, [paneKey, ref]);

    React.useEffect(() => {
        const node = ref.current;
        if (!node) return;
        // React's delegated wheel/touch listeners are passive. These must be
        // cancellable so one in-flight gesture cannot consume the new page.
        node.addEventListener("wheel", onWheel, { passive: false });
        node.addEventListener("touchmove", onTouchMove, { passive: false });
        return () => {
            node.removeEventListener("wheel", onWheel);
            node.removeEventListener("touchmove", onTouchMove);
        };
    }, [ref, onWheel, onTouchMove]);

    return { normalizedLines, onScroll, onTouchStart, onTouchEnd, onTouchCancel,
        topPullDistance, loadingOlderHistory: loadingHistorySessionId === historySessionId };
}

function WorkflowGlyph({ className = "", decorative = false }) {
    return React.createElement("svg", {
        className: `ps-workflow-glyph ${className}`.trim(),
        viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.5,
        ...(decorative ? { "aria-hidden": true } : { "aria-label": "Workflow", role: "img" }),
        focusable: "false",
    },
    React.createElement("rect", { x: 1, y: 7, width: 6, height: 6, rx: 1.5 }),
    React.createElement("rect", { x: 13, y: 1, width: 6, height: 6, rx: 1.5 }),
    React.createElement("rect", { x: 13, y: 13, width: 6, height: 6, rx: 1.5 }),
    React.createElement("path", { d: "M7 10h3M10 4v12m0-12h3m-3 12h3" }));
}

function Runs({ runs, theme }) {
    return React.createElement(React.Fragment, null,
        (runs || []).map((run, index, all) => {
            // The download hint trails the artifact link as its own run.
            const followsArtifactLink = index > 0 && Boolean(parseArtifactHref(all[index - 1]?.href));
            const style = {
                color: resolveColor(theme, run.color),
                backgroundColor: resolveColor(theme, run.backgroundColor),
                fontWeight: run.bold ? 700 : 400,
                textDecoration: run.underline ? "underline" : "none",
            };
            if (run?.role === "workflowOwner") {
                // OF-S2-5: the session has grown Workflows; the glyph with its words as its tooltip and accessible name.
                const words = run.title || "Has Workflows";
                return React.createElement("span", { key: index, className: "ps-workflow-owner-mark", title: words, role: "img", "aria-label": words,
                    "data-workflow-owner": "true" }, React.createElement(WorkflowGlyph, { decorative: true }));
            }
            if (run?.role === "identityPending") {
                // A token request from this session or its tree waits for the owner's Allow.
                return React.createElement("span", { key: index, className: "ps-identity-badge is-pending", style, title: "A tool call is waiting for you to Allow or Deny it." }, String(run.text || "").trim());
            }
            if (run?.role === "identityWaiting") {
                // A sign-in request expired unanswered: the session waits until the owner wakes it.
                return React.createElement("span", { key: index, className: "ps-identity-badge is-waiting", style, title: "Waiting on your approval. Open the session and click Retry and ask me, or send it any message." }, String(run.text || "").trim());
            }
            if (run?.role === "identityBadge") {
                // An identity (owner-bound) session, beside its title.
                return React.createElement("span", { key: index, className: "ps-identity-badge", title: run.title || undefined }, String(run.text || "").trim());
            }
            if (run?.role === "sessionKind") {
                // Stage 2.3: a session made for a package's Workflow Definition says which one.
                return React.createElement("span", { key: index, style, className: `ps-workflow-kind${run.workflowRef ? " is-coordinating" : ""}`,
                    ...(run.workflowRef ? { title: `Runs the Workflow ${run.workflowRef}`, "data-workflow-ref": run.workflowRef } : {}) },
                    React.createElement(WorkflowGlyph));
            }
            // A run flagged trailingRule renders its text then a CSS rule that
            // fills the remaining width — see selectors.js for why this is not
            // a repeated box-drawing character.
            if (run?.trailingRule) {
                return React.createElement("span", {
                    key: `${index}:rule`,
                    className: "ps-line-trailing-rule",
                    style,
                }, run.text || "");
            }
            const href = String(run?.href || "").trim();
            const isExternalHref = /^https?:\/\//i.test(href);
            // artifact:// links used to render as an inert span — the only
            // affordance was "press a to download", which is the wrong verb
            // for a patch you want to READ. They now render as a card that
            // opens the artifact reader.
            const artifactRef = parseArtifactHref(href);

            if (artifactRef) {
                return React.createElement(ArtifactLink, {
                    key: index,
                    artifactRef,
                    style,
                });
            }

            const text = followsArtifactLink
                ? stripArtifactDownloadHint(run.text || "")
                : (run.text || "");
            if (followsArtifactLink && !text) return null;

            return isExternalHref
                ? React.createElement("a", {
                    key: index,
                    className: "ps-md-link",
                    href,
                    target: "_blank",
                    rel: "noreferrer",
                    style,
                }, text)
                : React.createElement("span", {
                    key: index,
                    className: run?.role === "streamingCaret" ? "ps-streaming-caret" : undefined,
                    style,
                }, text);
        }),
    );
}

function SystemNoticeLine({ line, theme }) {
    const [open, setOpen] = React.useState(false);
    const body = String(line?.body || "").trim();
    const className = `ps-system-notice${line?.liveReasoning || line?.streamReasoning ? " is-live-reasoning" : ""}${line?.workflowProgress ? " ps-workflow-progress" : ""}`;
    return React.createElement("details", { className, onToggle: (event) => setOpen(event.currentTarget.open) },
        React.createElement("summary", {
            className: "ps-system-notice-summary",
            style: { color: resolveColor(theme, line?.color) || "var(--ps-muted)" },
        },
        line?.workflowProgress ? React.createElement(WorkflowGlyph, { decorative: true }) : null,
        React.createElement("span", { className: "ps-system-notice-summary-text",
            ...(line?.workflowProgress ? { "aria-live": "polite", "aria-atomic": true } : {}) },
            line?.workflowProgress ? String(line.text).replace(`${WORKFLOW_SESSION_GLYPH} `, "") : line?.text || "System notice")),
        body && open
            ? React.createElement("div", { className: "ps-system-notice-body" },
                React.createElement(MarkdownPreviewContent, { content: body, theme }))
            : null);
}


function ChatActivityRun({ calls }) {
    const latest = calls[calls.length - 1] || {};
    // The header's words (ui/core chat-activity.js): a failed state never sits beside the name of a call that succeeded;
    // a group with a failed call says "N of M failed" and names them. The group itself reads failed only when its latest
    // call failed, and it starts closed (main #278).
    const { countLabel, latestName, latestTitle, active, failed, status, since, failedNames } = chatActivityRunHeader(calls);
    const latestFailed = latest.status === "Failed";
    const [open, setOpen] = React.useState(false);
    const viewportRef = React.useRef(null);
    const followRef = React.useRef(true);
    const updateKey = `${latest.callKey || ""}:${latest.status || ""}:${String(latest.body || "").length}`;

    React.useLayoutEffect(() => {
        const viewport = viewportRef.current;
        if (open && viewport && followRef.current) viewport.scrollTop = viewport.scrollHeight;
    }, [open, calls.length, updateKey]);

    const runKey = calls[0]?.callKey || latest.callKey || "";
    return React.createElement("details", {
        className: `ps-native-tasks ps-activity-run${latestFailed ? " is-failed" : active ? " is-working" : " is-done"}`,
        "data-scroll-key": runKey ? `calls:${runKey}` : undefined,
        open,
        onToggle: (event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); },
    },
    React.createElement("summary", { className: "ps-native-tasks-header ps-activity-run-summary" },
        React.createElement("span", { className: "ps-native-tasks-title" },
            React.createElement("span", { className: "ps-native-task-branch", "aria-hidden": true }, "⌘"),
            countLabel),
        // While a call runs, only its words give way on a narrow screen. The time stays. On a phone (a grid) it has the whole row.
        since ? React.createElement("span", { className: "ps-activity-run-latest", title: latestTitle, style: { display: "flex", flexBasis: 0, gridColumn: "1 / -1" } },
            React.createElement("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, `running: ${latestName}`),
            React.createElement("span", { style: { flex: "none" } }, `\u00a0· since ${since}`))
            : React.createElement("span", { className: "ps-activity-run-latest", title: latestTitle }, `latest: ${latestName}`),
        React.createElement("span", { className: `ps-activity-run-status${failed ? " is-failed" : ""}`,
            title: failed && failedNames.length ? `Failed: ${failedNames.join(", ")}` : undefined }, status),
        React.createElement("span", { className: "ps-activity-run-chevron", "aria-hidden": true }, "›")),
    React.createElement("div", {
        ref: viewportRef,
        className: "ps-activity-run-viewport",
        role: "region",
        "aria-label": `${countLabel} activity log`,
        tabIndex: 0,
        onScroll: (event) => {
            event.stopPropagation();
            followRef.current = getScrollDistanceToBottom(event.currentTarget) <= 24;
        },
        onWheel: (event) => {
            if (event.deltaY < 0) followRef.current = false;
        },
        onTouchStart: () => {
            followRef.current = false;
        },
    }, calls.map((call) => React.createElement(ChatCallLine, { key: call.callKey, line: call }))),
    React.createElement("div", { className: "ps-activity-run-footer" },
        `Showing ${calls.length} ${calls.length === 1 ? "entry" : "entries"} · Scroll for earlier activity`));
}

/**
 * A canvas action is a button press inside the drawn page, not something the
 * viewer typed. Printing the raw `[canvas-action] {…}` JSON as a chat message
 * buries the conversation in plumbing, so it renders as one collapsed row —
 * the same affordance as a system notice — that opens to show the exact
 * payload the page sent.
 */
function CanvasActionLine({ line, theme }) {
    const payload = String(line?.canvasActionPayload || "").trim();
    const name = line?.canvasActionName || "action";
    const detail = String(line?.canvasActionDetail || "").trim();
    const time = String(line?.canvasActionTime || "").trim();
    return React.createElement("details", { className: "ps-system-notice ps-canvas-action" },
        React.createElement("summary", {
            className: "ps-system-notice-summary ps-canvas-action-summary",
            style: { color: resolveColor(theme, "gray") || "var(--ps-muted)" },
        },
        React.createElement("span", { className: "ps-canvas-action-tag" }, "canvas"),
        React.createElement("span", { className: "ps-system-notice-summary-text" },
            `${name}${detail ? ` — ${detail}` : ""}`),
        time ? React.createElement("span", { className: "ps-canvas-action-time" }, time) : null),
        payload
            ? React.createElement("div", { className: "ps-system-notice-body" },
                React.createElement("pre", { className: "ps-canvas-action-payload" }, payload))
            : null);
}

/**
 * Coalesce high-frequency dispatches to one per animation frame.
 *
 * pointermove and scroll fire many times per frame, and each dispatch
 * notifies every subscriber, so a loaded transcript re-renders repeatedly
 * between two painted frames — work that is thrown away before it is ever
 * seen. Collapsing to one dispatch per frame keeps the interaction
 * responsive without changing what the state ends up as: the LAST value in
 * the frame wins, which is the one the user is actually looking at.
 */
function useFrameCoalescedCallback(fn) {
    const frameRef = React.useRef(0);
    const argsRef = React.useRef(null);
    const fnRef = React.useRef(fn);
    fnRef.current = fn;

    React.useEffect(() => () => {
        if (frameRef.current) cancelAnimationFrame(frameRef.current);
    }, []);

    return React.useCallback((...args) => {
        argsRef.current = args;
        if (frameRef.current) return;
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = 0;
            const pending = argsRef.current;
            argsRef.current = null;
            if (pending) fnRef.current(...pending);
        });
    }, []);
}

/**
 * Rendering a transcript is proportional to its length, so it must not repeat
 * for state changes that do not alter the lines — scroll offset and pane
 * resize both notify every subscriber. Memoizing on the line object keeps
 * React from reconciling thousands of rows on every scroll event.
 */
const Line = React.memo(function Line({ line, theme, className = "" }) {
    const lineClassName = className ? `ps-line ${className}` : "ps-line";
    if (!line) {
        return React.createElement("div", { className: lineClassName }, " ");
    }
    if (line.kind === "systemNotice") {
        return React.createElement(SystemNoticeLine, { line, theme });
    }
    // Checked before `kind`: the canvas-action line carries runs for the host
    // but the portal renders it as its own collapsed row, not as those runs.
    if (line.canvasAction) {
        return React.createElement(CanvasActionLine, { line, theme });
    }
    if (line.kind === "codeFence") {
        const isDiff = isDiffLanguage(line.language);
        return React.createElement("section", {
            className: `ps-md-code-block ps-chat-code-block${isDiff ? " is-diff" : ""}`,
        },
            React.createElement("div", { className: "ps-md-code-header" }, line.language || "text"),
            React.createElement("pre", { className: "ps-md-code-pre" },
                React.createElement("code", null, isDiff
                    ? renderDiffCode(line.content || "", theme)
                    : renderHighlightedCode(line.content || "", line.language, theme))));
    }
    if (line.kind === "runs") {
        return React.createElement("div", { className: lineClassName },
            React.createElement(Runs, { runs: line.runs, theme }));
    }
    return React.createElement("div", {
        className: lineClassName,
        style: {
            color: resolveColor(theme, line.color),
            backgroundColor: resolveColor(theme, line.backgroundColor),
            fontWeight: line.bold ? 700 : 400,
            textDecoration: line.underline ? "underline" : "none",
        },
    }, line.text || " ");
});

function lineText(line) {
    if (!line) return "";
    if (line.kind === "runs") return runsToText(line.runs);
    if (line.kind === "codeFence") return String(line.content || "");
    return String(line.text || "");
}

function usePanePixelScroll(ref, scrollOffset, paneKey, controller) {
    // See useScrollSync for rationale on the programmatic-scroll guard.
    const programmaticScrollRef = React.useRef(false);

    React.useLayoutEffect(() => {
        const node = ref.current;
        // No paneKey means nobody is driving this pane's offset, so leave the
        // scroller entirely alone. Writing scrollTop back during a touch fling
        // interrupts momentum every frame — which is why the preview felt
        // stiff next to the transcript — and the SCROLL_ROW_HEIGHT
        // quantization makes it snap as well.
        if (!node || !paneKey) return;
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        const nextScrollTop = Math.min(maxScroll, Math.max(0, Number(scrollOffset) || 0) * SCROLL_ROW_HEIGHT);
        if (Math.abs(node.scrollTop - nextScrollTop) > 2) {
            programmaticScrollRef.current = true;
            node.scrollTop = nextScrollTop;
            window.requestAnimationFrame(() => {
                programmaticScrollRef.current = false;
            });
        }
    }, [ref, scrollOffset, paneKey]);

    return React.useCallback((event) => {
        if (programmaticScrollRef.current) return;
        const node = ref.current;
        if (!node || !paneKey) return;
        // React simulates bubbling for onScroll, so scrolling a code block or
        // table INSIDE the document also fires this handler. Acting on it
        // recorded the pane offset from an inner element's scroll state and
        // then wrote it back to the outer scroller — horizontally scrolling a
        // fenced code block snapped the whole markdown preview to the top.
        // Only the pane's own scroller may drive the pane's offset.
        if (event && event.target !== node) return;
        // See useScrollSync — ignore browser auto-clamp during a
        // transient empty/loading body.
        if (node.scrollHeight <= node.clientHeight) return;
        controller.dispatch({
            type: "ui/scroll",
            pane: paneKey,
            offset: Math.max(0, node.scrollTop) / SCROLL_ROW_HEIGHT,
        });
    }, [controller, paneKey, ref]);
}

// ── Code syntax highlighting ──────────────────────────────────────────────
// A dependency-free tokenizer. Vendoring a real highlighter (highlight.js,
// prism) is not worth the offline-vendor cost for what fenced blocks in a
// chat transcript need: comments, strings, numbers, keywords, and call
// targets. Token colors resolve through the active THEME (same path as
// markdown links), so every theme — light or dark — stays coherent.

const CODE_LANGUAGE_ALIASES = {
    js: "js", jsx: "js", mjs: "js", cjs: "js", javascript: "js",
    ts: "js", tsx: "js", typescript: "js",
    json: "json", jsonc: "json",
    py: "python", python: "python",
    sh: "shell", bash: "shell", zsh: "shell", shell: "shell", console: "shell",
    sql: "sql", postgres: "sql", postgresql: "sql", psql: "sql",
    rs: "rust", rust: "rust",
    go: "go", golang: "go",
    yaml: "yaml", yml: "yaml",
    css: "css", scss: "css",
};

// ── Diff blocks ───────────────────────────────────────────────────────────
// A ```diff fence is line-oriented, not token-oriented: running it through
// the generic tokenizer colored Rust/JS keywords inside the payload while
// leaving the +/- semantics — the only thing that matters in a diff — as
// undifferentiated text. Diffs are classified per line instead.

const DIFF_LANGUAGES = new Set(["diff", "patch", "udiff"]);

/**
 * Diff-shaped artifacts. Recognized by extension AND by content type, because
 * an agent may write either `.patch`/`.diff` or a text/x-patch blob under some
 * other name.
 */
const DIFF_ARTIFACT_RE = /\.(patch|diff)$/i;
const IMAGE_CONTENT_TYPE_RE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml|x-icon|vnd\.microsoft\.icon)$/i;
const IMAGE_FILENAME_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
// Artifacts are stored with whatever content type the uploader declared, and
// agents routinely write .svg as text/plain. A blob: URL carries its type
// straight to <img>, which renders nothing for a non-image type — so the
// extension is the fallback source of truth when the stored type is not one.
const IMAGE_MIME_BY_EXTENSION = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    ico: "image/x-icon",
};

function imageMimeFromFilename(filename) {
    const match = /\.([a-z0-9]+)$/i.exec(String(filename || ""));
    return match ? (IMAGE_MIME_BY_EXTENSION[match[1].toLowerCase()] || null) : null;
}

/** Map an artifact filename to a highlighter language, or null for plain text. */
const CODE_ARTIFACT_LANGUAGES = {
    js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", json: "json", jsonl: "json",
    py: "python", rs: "rust", go: "go", java: "java", rb: "ruby",
    sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml",
    toml: "toml", sql: "sql", css: "css", html: "html", xml: "xml",
};

/**
 * Strip a leading YAML frontmatter block from markdown.
 *
 * The renderer has no concept of frontmatter, so `---\ntitle: x\n---` was
 * collapsed into a paragraph and rendered as prose above the document — which
 * read as the title being duplicated, since the doc's own H1 follows it.
 * Document viewers hide frontmatter; only strip a block that starts on line 1
 * and closes, so a document opening with a thematic break is untouched.
 */
function stripYamlFrontmatter(content) {
    const text = String(content || "");
    if (!/^---[ \t]*\r?\n/.test(text)) return text;
    const close = /\r?\n---[ \t]*(\r?\n|$)/.exec(text.slice(3));
    if (!close) return text;
    return text.slice(3 + close.index + close[0].length);
}

const HTML_ARTIFACT_RE = /\.(html?|xhtml)$/i;

/**
 * HTML-shaped artifacts, recognized by extension OR content type — the same
 * belt-and-braces rule the diff and tabular predicates use, because an agent
 * may write `text/html` bytes under a name we would not guess.
 */
function isHtmlArtifact(filename, contentType) {
    if (HTML_ARTIFACT_RE.test(String(filename || ""))) return true;
    return /^(text\/html|application\/xhtml\+xml)$/i.test(String(contentType || "").trim().split(";")[0]);
}

const TABULAR_ARTIFACT_RE = /\.(csv|tsv)$/i;

function isTabularArtifact(filename, contentType) {
    if (TABULAR_ARTIFACT_RE.test(String(filename || ""))) return true;
    return /^text\/(csv|tab-separated-values)$/i.test(String(contentType || "").trim());
}

/**
 * Tabular preview.
 *
 * Parsing is delegated to Papa Parse rather than split(",") because the cases
 * that break naive parsers are exactly the ones real exports contain: quoted
 * fields holding commas, embedded newlines inside a quoted cell, and escaped
 * quotes. It is loaded lazily so opening a .md never pays for the parser.
 *
 * Rendering is our own table, not a viewer library's: the preview has to
 * inherit the active theme's chrome (Win95 bevels, MS-DOS reverse video), and
 * a drop-in viewer ships its own styling that cannot participate in that.
 */
const TABULAR_MAX_ROWS = 2000;

/**
 * Quote a cell for TSV the way a spreadsheet expects: only when the value
 * would otherwise break the row/column framing.
 */
function tsvCell(value) {
    const text = String(value ?? "");
    return /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function TabularPreview({ content, filename }) {
    const [parsed, setParsed] = React.useState(null);
    const wrapRef = React.useRef(null);
    const tableRef = React.useRef(null);
    const anchorCellRef = React.useRef(null);

    React.useEffect(() => {
        let cancelled = false;
        setParsed(null);
        import("papaparse")
            .then((mod) => {
                if (cancelled) return;
                const Papa = mod.default || mod;
                const delimiter = /\.tsv$/i.test(String(filename || "")) ? "\t" : "";
                const out = Papa.parse(String(content || "").trim(), {
                    delimiter,
                    skipEmptyLines: "greedy",
                });
                setParsed({ rows: out.data || [], errors: out.errors || [] });
            })
            .catch(() => { if (!cancelled) setParsed({ rows: null, errors: [{ message: "parser unavailable" }] }); });
        return () => { cancelled = true; };
    }, [content, filename]);

    // The drag can end anywhere, including outside the pane or the window.
    React.useEffect(() => {
        const release = () => { anchorCellRef.current = null; };
        window.addEventListener("mouseup", release);
        return () => window.removeEventListener("mouseup", release);
    }, []);

    /** Select whole cells: snap both range ends to cell boundaries. */
    const selectCellSpan = React.useCallback((a, b) => {
        if (!a || !b) return;
        const selection = window.getSelection();
        if (!selection) return;
        const backwards = !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING);
        const range = document.createRange();
        range.setStartBefore(backwards ? b : a);
        range.setEndAfter(backwards ? a : b);
        selection.removeAllRanges();
        selection.addRange(range);
    }, []);

    const cellFrom = (event) => (event.target?.closest ? event.target.closest("td,th") : null);

    const onMouseDown = React.useCallback((event) => {
        if (event.button !== 0) return;
        const cell = cellFrom(event);
        if (!cell) return;
        // Suppress the native character-level selection before it starts, then
        // take focus by hand (preventDefault would otherwise deny it, and the
        // wrapper needs focus for Ctrl+A to reach us).
        event.preventDefault();
        wrapRef.current?.focus();
        anchorCellRef.current = cell;
        selectCellSpan(cell, cell);
    }, [selectCellSpan]);

    const onMouseMove = React.useCallback((event) => {
        if (!anchorCellRef.current || !(event.buttons & 1)) return;
        const cell = cellFrom(event);
        if (cell) selectCellSpan(anchorCellRef.current, cell);
    }, [selectCellSpan]);

    // Ctrl/Cmd+A selects the TABLE, not the page. Scoped to the pane, so it only
    // applies once the table has focus.
    const onKeyDown = React.useCallback((event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
        if (event.key !== "a" && event.key !== "A") return;
        const table = tableRef.current;
        const selection = window.getSelection();
        if (!table || !selection) return;
        event.preventDefault();
        event.stopPropagation();
        const range = document.createRange();
        range.selectNodeContents(table);
        selection.removeAllRanges();
        selection.addRange(range);
    }, []);

    /**
     * Emit real TSV rather than trusting each browser's table serializer, so a
     * paste into a spreadsheet lands in the right cells every time.
     */
    const onCopy = React.useCallback((event) => {
        const table = tableRef.current;
        const selection = window.getSelection();
        if (!table || !selection || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        const rows = new Map();
        for (const cell of table.querySelectorAll("th,td")) {
            if (!range.intersectsNode(cell)) continue;
            const row = cell.parentElement;
            if (!rows.has(row)) rows.set(row, []);
            rows.get(row).push(tsvCell(cell.textContent));
        }
        // Nothing of the table is selected — leave the event alone.
        if (rows.size === 0) return;
        event.clipboardData.setData("text/plain", Array.from(rows.values(), (cells) => cells.join("\t")).join("\n"));
        event.preventDefault();
    }, []);

    if (!parsed) {
        return React.createElement("div", { className: "ps-csv-status" }, "Parsing…");
    }
    // Fall back to the raw text rather than showing nothing: a file that will
    // not parse is still readable, and hiding it would be worse than plain.
    if (!parsed.rows || parsed.rows.length === 0) {
        return React.createElement("pre", { className: "ps-md-code-pre" },
            React.createElement("code", null, String(content || "")));
    }

    const [header, ...body] = parsed.rows;

    // Width is the WIDEST row, not the header's. A data row with more cells
    // than the header is malformed but common (trailing delimiters, a short
    // header), and papaparse reports no error for it — iterating the header
    // would silently drop those cells, which is the one thing a data viewer
    // must never do. Reduce, not Math.max(...rows): spreading tens of
    // thousands of arguments overflows the stack.
    const columnCount = body.reduce((max, row) => Math.max(max, row.length), header.length);
    const columns = Array.from({ length: columnCount }, (_, i) => header[i] ?? "");

    // Cap the DOM. A 1 MiB CSV (the artifact ceiling) can be ~20k rows, and
    // 20k × N cells makes the pane unusable. Showing a bounded window and
    // saying so is better than hanging the tab.
    const truncated = body.length > TABULAR_MAX_ROWS;
    const visible = truncated ? body.slice(0, TABULAR_MAX_ROWS) : body;

    // No row/column tally — it is not part of the file, and a footer under the
    // table is one more thing to avoid when copying. The only notes worth
    // showing are the ones that say the view is NOT the whole truth.
    const notes = [];
    if (truncated) notes.push(`showing first ${TABULAR_MAX_ROWS} of ${body.length} rows`);
    if (parsed.errors.length) notes.push(`${parsed.errors.length} parse warning${parsed.errors.length === 1 ? "" : "s"}`);

    return React.createElement("div", {
        className: "ps-csv-wrap",
        ref: wrapRef,
        tabIndex: 0,
        onMouseDown,
        onMouseMove,
        onKeyDown,
        onCopy,
    },
        React.createElement("table", { className: "ps-csv-table", ref: tableRef },
            React.createElement("thead", null,
                React.createElement("tr", null,
                    columns.map((cell, i) => React.createElement("th", { key: `h${i}` }, String(cell ?? ""))))),
            React.createElement("tbody", null,
                visible.map((row, r) => React.createElement("tr", { key: `r${r}` },
                    columns.map((_, c) => React.createElement("td", { key: `c${c}` }, String(row[c] ?? ""))))))),
        notes.length
            ? React.createElement("div", { className: "ps-csv-status" }, notes.join(" · "))
            : null);
}

function codeLanguageForArtifact(filename) {
    const ext = /\.([A-Za-z0-9]+)$/.exec(String(filename || ""));
    if (!ext) return null;
    return CODE_ARTIFACT_LANGUAGES[ext[1].toLowerCase()] || null;
}

function isDiffArtifact(filename, contentType) {
    if (DIFF_ARTIFACT_RE.test(String(filename || ""))) return true;
    return /^text\/x-(patch|diff)$/i.test(String(contentType || "").trim());
}

/**
 * Drop the host's "(press a to download)" tail that the shared link decorator
 * appends after an artifact link.
 *
 * It arrives as ordinary text immediately following the link, so it survives
 * into the portal where the key does not exist and download is the wrong verb
 * anyway — the card next to it opens a reader. Matched against the exported
 * constant rather than a second copy of the literal.
 */
function stripArtifactDownloadHint(text) {
    const value = String(text ?? "");
    if (value.startsWith(ARTIFACT_DOWNLOAD_HINT)) return value.slice(ARTIFACT_DOWNLOAD_HINT.length);
    // Leading whitespace already consumed by a preceding run/token.
    const trimmedHint = ARTIFACT_DOWNLOAD_HINT.trimStart();
    if (value.startsWith(trimmedHint)) return value.slice(trimmedHint.length);
    return value;
}

/** Parse an `artifact://<sessionId>/<filename>` href. */
function parseArtifactHref(href) {
    const match = /^artifact:\/\/([^/]+)\/(.+)$/i.exec(String(href || "").trim());
    if (!match) return null;
    try {
        return { sessionId: match[1], filename: decodeURIComponent(match[2]) };
    } catch {
        return { sessionId: match[1], filename: match[2] };
    }
}

/**
 * Controller access for deeply-nested renderers.
 *
 * The markdown/run renderers are called from many places and never took a
 * controller — threading one through every call site to make a single link
 * type clickable would touch far more code than the feature is worth.
 */
const ControllerContext = React.createContext(null);

/**
 * Classify an artifact for display: what kind of thing it is, said in words a
 * reader recognizes rather than a file extension.
 *
 * HTML is called out as its own kind because it behaves differently from every
 * other artifact — it opens as a live rendered page rather than as text — and
 * the card should promise that before the click, not after.
 */
function describeArtifact(filename) {
    const name = String(filename || "");
    const ext = (/\.([A-Za-z0-9]+)$/.exec(name)?.[1] || "").toLowerCase();
    if (isHtmlArtifact(name)) return { kind: "page", type: "HTML", noun: "Page" };
    if (isDiffArtifact(name)) return { kind: "diff", type: ext.toUpperCase() || "DIFF", noun: "Diff" };
    if (IMAGE_FILENAME_RE.test(name)) return { kind: "image", type: ext.toUpperCase(), noun: "Image" };
    if (isTabularArtifact(name)) return { kind: "table", type: ext.toUpperCase(), noun: "Table" };
    if (/\.md$/i.test(name)) return { kind: "doc", type: "MD", noun: "Document" };
    if (codeLanguageForArtifact(name)) return { kind: "code", type: ext.toUpperCase(), noun: "Code" };
    return { kind: "file", type: ext.toUpperCase() || "FILE", noun: "File" };
}

/**
 * A filename read as a title: drop the extension, drop a trailing date stamp,
 * and turn separators into spaces. `icm-pg-outage-chain-20260805.html` reads as
 * "Icm pg outage chain" — the same move a document viewer makes, because the
 * card is a thing you recognize at a glance, not a path you retype.
 */
function artifactCardTitle(filename) {
    const base = String(filename || "").replace(/\.[A-Za-z0-9]+$/, "");
    const undated = base.replace(/[-_ ]?\d{6,8}$/, "");
    const words = (undated || base).replace(/[-_]+/g, " ").trim();
    if (!words) return String(filename || "Artifact");
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Per-kind mark for the card's thumbnail. Inline SVG so it inherits color. */
function ArtifactCardGlyph({ kind }) {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" };
    const inner = kind === "page"
        // A browser window: what you get is a rendered page, not a file.
        ? [
            React.createElement("rect", { key: "w", x: 2.5, y: 3.5, width: 15, height: 13, rx: 2, ...stroke }),
            React.createElement("path", { key: "b", d: "M2.5 7.5h15", ...stroke }),
            React.createElement("circle", { key: "d", cx: 5.2, cy: 5.5, r: 0.7, fill: "currentColor", stroke: "none" }),
        ]
        : kind === "image"
            ? [
                React.createElement("rect", { key: "f", x: 2.5, y: 3.5, width: 15, height: 13, rx: 2, ...stroke }),
                React.createElement("path", { key: "m", d: "M2.5 13l4-4 4 3.5 3-2.5 3.5 3", ...stroke }),
            ]
            : kind === "table"
                ? [
                    React.createElement("rect", { key: "f", x: 2.5, y: 3.5, width: 15, height: 13, rx: 2, ...stroke }),
                    React.createElement("path", { key: "g", d: "M2.5 8h15M8 8v8.5M2.5 12.5h15", ...stroke }),
                ]
                : [
                    // Document: a page with a folded corner and text lines.
                    React.createElement("path", { key: "p", d: "M5 2.5h6.5L16 7v10.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1z", ...stroke }),
                    React.createElement("path", { key: "c", d: "M11.5 2.5V7H16", ...stroke }),
                    kind === "diff"
                        ? React.createElement("path", { key: "t", d: "M7 11h6M10 8.5v5", ...stroke })
                        : React.createElement("path", { key: "t", d: "M7 10.5h6M7 13.5h4", ...stroke }),
                ];
    return React.createElement("svg", {
        className: "ps-artifact-card-glyph",
        viewBox: "0 0 20 20",
        "aria-hidden": "true",
    }, inner);
}

/**
 * An artifact in the transcript, as a card rather than a link.
 *
 * The old inline link was a coloured filename followed by "(press a to
 * download)" — a keystroke that does not exist in a browser, describing the
 * wrong verb for something you want to read. A card names the thing, says what
 * kind it is, and opens the reader on click.
 */
function ArtifactLink({ artifactRef }) {
    const controller = React.useContext(ControllerContext);
    const descriptor = describeArtifact(artifactRef.filename);
    const onOpen = React.useCallback((event) => {
        event.preventDefault();
        event.stopPropagation();
        openArtifactFromChat(controller, artifactRef.sessionId, artifactRef.filename);
    }, [controller, artifactRef.sessionId, artifactRef.filename]);

    // Deliberately NOT given the surrounding run's inline style. That style
    // carries the link colour and underline the transcript uses for inline
    // links, and inheriting it painted the card's title as underlined accent
    // text — a card is a surface, not a phrase.
    return React.createElement("button", {
        type: "button",
        className: `ps-artifact-card is-${descriptor.kind}`,
        onClick: onOpen,
        title: `Open ${artifactRef.filename}`,
    },
    React.createElement("span", { className: "ps-artifact-card-thumb", "aria-hidden": "true" },
        React.createElement(ArtifactCardGlyph, { kind: descriptor.kind })),
    React.createElement("span", { className: "ps-artifact-card-text" },
        React.createElement("span", { className: "ps-artifact-card-title" }, artifactCardTitle(artifactRef.filename)),
        React.createElement("span", { className: "ps-artifact-card-meta" }, `${descriptor.noun} · ${descriptor.type}`)),
    React.createElement("span", { className: "ps-artifact-card-open" }, "Open"));
}

/**
 * Open an artifact from the transcript.
 *
 * Desktop gets the takeover pane — the chat stays visible beside it, which is
 * the whole point of following a link from a conversation. A phone has no room
 * for two things at once and keeps the full-viewport overlay.
 */
function openArtifactFromChat(controller, sessionId, filename) {
    if (!controller?.revealArtifact) return;
    if (controller.openChatArtifact) {
        Promise.resolve(controller.openChatArtifact(sessionId, filename)).catch(() => {});
        return;
    }
    const isPhone = matchesMobileViewport();
    // Whether ✕ hands the column back or collapses it again is decided inside
    // revealArtifact, from the layout it can already see.
    Promise.resolve(isPhone
        ? controller.revealArtifact(sessionId, filename, { fullscreen: true })
        : controller.revealArtifact(sessionId, filename, { pane: true })).catch(() => {});
}

function isDiffLanguage(language) {
    return DIFF_LANGUAGES.has(String(language || "").trim().toLowerCase());
}

// File/meta headers are matched BEFORE +/- so "--- a/x" and "+++ b/x" are not
// mistaken for removed/added lines.
const DIFF_META_PATTERN = /^(?:diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename (?:from|to) |copy (?:from|to) |Binary files |GIT binary patch|\\)/;

function classifyDiffLine(line) {
    if (DIFF_META_PATTERN.test(line)) return "meta";
    if (line.startsWith("@@")) return "hunk";
    if (line.startsWith("+")) return "add";
    if (line.startsWith("-")) return "del";
    return "context";
}

const DIFF_LINE_COLORS = { add: "green", del: "red", hunk: "cyan", meta: "gray" };

function renderDiffCode(content, theme) {
    const lines = String(content || "").replace(/\n$/, "").split("\n");
    return lines.map((line, index) => {
        const kind = classifyDiffLine(line);
        const color = DIFF_LINE_COLORS[kind];
        // Payload lines carry their +/-/space in column 1. Split it off into
        // a gutter (GitHub/GitLab/VS Code all do this) so the marker stops
        // colliding with the code, wrapped lines hang under the text column
        // instead of under the marker, and a copied selection yields clean
        // code — the gutter is user-select:none. Meta/hunk lines have no
        // marker but keep the empty gutter so every line stays aligned.
        // Only strip column 1 when it really IS a marker. "context" is the
        // fallback for every unrecognized line, so slicing it unconditionally
        // ate the first real character of anything that is not a unified-diff
        // body line — GIT binary patch payload ("delta 142", "zcmV;91Ru…"),
        // format-patch commit prose, mbox headers. Real context lines start
        // with a space; those still get their marker split off.
        const hasMarker = kind === "add" || kind === "del"
            || (kind === "context" && line.startsWith(" "));
        const marker = hasMarker ? line.slice(0, 1) : "";
        const text = hasMarker ? line.slice(1) : line;
        return React.createElement("span", {
            key: `d:${index}`,
            className: `ps-diff-line is-${kind}`,
            style: color ? { color: resolveColor(theme, color) || undefined } : undefined,
        },
            React.createElement("span", {
                className: "ps-diff-marker",
                // Decorative: the tint already carries the meaning visually,
                // and the row is announced by its text.
                "aria-hidden": "true",
            }, marker.trim()),
            React.createElement("span", { className: "ps-diff-text" }, text));
    });
}

function isMermaidLanguage(language) {
    return String(language || "").trim().toLowerCase() === "mermaid";
}

const CODE_KEYWORDS = {
    js: new Set(["async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export", "extends", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "let", "new", "of", "return", "static", "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "yield", "true", "false", "null", "undefined", "interface", "type", "enum", "implements", "readonly", "public", "private", "protected"]),
    python: new Set(["and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "False", "try", "while", "with", "yield", "self"]),
    shell: new Set(["if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "in", "function", "return", "export", "local", "set", "echo", "cd", "sudo", "source"]),
    sql: new Set(["select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create", "table", "alter", "drop", "index", "join", "left", "right", "inner", "outer", "on", "group", "order", "by", "having", "limit", "offset", "and", "or", "not", "null", "as", "distinct", "union", "all", "case", "when", "then", "else", "end", "with", "returning", "primary", "key", "foreign", "references", "default", "constraint", "begin", "commit", "rollback"]),
    rust: new Set(["as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while"]),
    go: new Set(["break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch", "type", "var", "nil", "true", "false"]),
    json: new Set(["true", "false", "null"]),
    yaml: new Set(["true", "false", "null", "yes", "no"]),
    css: new Set(["important", "media", "keyframes", "import", "supports"]),
};

// Scanner rules per family. Order matters: comments and strings first so a
// `#` or quote inside them never re-enters another rule. Sticky (`y`) so a
// rule only ever matches at the current cursor.
function codeScannerRules(lang) {
    const hashComment = { type: "comment", re: /#[^\n]*/y };
    const slashComment = { type: "comment", re: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y };
    const dashComment = { type: "comment", re: /--[^\n]*|\/\*[\s\S]*?\*\//y };
    const number = { type: "number", re: /\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b0[xX][0-9a-fA-F]+\b/y };
    const identifier = { type: "identifier", re: /[A-Za-z_$][\w$]*/y };
    const dq = { type: "string", re: /"(?:\\.|[^"\\])*"?/y };
    const sq = { type: "string", re: /'(?:\\.|[^'\\])*'?/y };
    const backtick = { type: "string", re: /`(?:\\.|[^`\\])*`?/y };
    const pyTriple = { type: "string", re: /"""[\s\S]*?"""|'''[\s\S]*?'''/y };

    switch (lang) {
        case "python":
            return [hashComment, pyTriple, dq, sq, number, identifier];
        case "shell":
            return [hashComment, dq, sq, number, identifier];
        case "sql":
            return [dashComment, sq, dq, number, identifier];
        case "yaml":
            return [hashComment, dq, sq, number, identifier];
        case "json":
            return [dq, number, identifier];
        case "css":
            return [{ type: "comment", re: /\/\*[\s\S]*?\*\//y }, dq, sq, number, identifier];
        default:
            return [slashComment, dq, sq, backtick, number, identifier];
    }
}

const CODE_TOKEN_COLORS = {
    comment: "gray",
    string: "green",
    number: "yellow",
    keyword: "magenta",
    fn: "cyan",
};

// Blocks past this size skip highlighting — a chat transcript should never
// pay tokenizer cost for a dumped file.
const CODE_HIGHLIGHT_MAX_CHARS = 20000;

// Tokenizing runs inside the render path, so an unmemoized transcript
// re-highlights EVERY code block on every render (a keystroke in the
// composer re-renders the pane). Results are content-addressed and cached;
// the cap keeps a long-lived session from growing this without bound.
const CODE_TOKEN_CACHE = new Map();
const CODE_TOKEN_CACHE_MAX = 120;

function tokenizeCodeCached(source, language) {
    const key = `${language || ""}\u0000${source}`;
    const hit = CODE_TOKEN_CACHE.get(key);
    if (hit) {
        // Refresh LRU position.
        CODE_TOKEN_CACHE.delete(key);
        CODE_TOKEN_CACHE.set(key, hit);
        return hit;
    }
    const tokens = tokenizeCode(source, language);
    CODE_TOKEN_CACHE.set(key, tokens);
    if (CODE_TOKEN_CACHE.size > CODE_TOKEN_CACHE_MAX) {
        CODE_TOKEN_CACHE.delete(CODE_TOKEN_CACHE.keys().next().value);
    }
    return tokens;
}

function tokenizeCode(source, language) {
    const lang = CODE_LANGUAGE_ALIASES[String(language || "").trim().toLowerCase()] || "default";
    const keywords = CODE_KEYWORDS[lang] || CODE_KEYWORDS.js;
    const rules = codeScannerRules(lang);
    const tokens = [];
    let cursor = 0;
    let plainStart = 0;

    const flushPlain = (end) => {
        if (end > plainStart) tokens.push({ type: "plain", text: source.slice(plainStart, end) });
    };

    while (cursor < source.length) {
        let hit = null;
        for (const rule of rules) {
            rule.re.lastIndex = cursor;
            const match = rule.re.exec(source);
            if (match && match.index === cursor && match[0].length > 0) {
                hit = { type: rule.type, text: match[0] };
                break;
            }
        }
        if (!hit) {
            cursor += 1;
            continue;
        }
        let type = hit.type;
        if (type === "identifier") {
            if (keywords.has(hit.text)) {
                type = "keyword";
            } else {
                // A call target reads as a function; anything else is plain.
                const after = source.slice(cursor + hit.text.length);
                type = /^\s*\(/.test(after) ? "fn" : "plain";
            }
        }
        if (type === "plain") {
            cursor += hit.text.length;
            continue;
        }
        flushPlain(cursor);
        tokens.push({ type, text: hit.text });
        cursor += hit.text.length;
        plainStart = cursor;
    }
    flushPlain(source.length);
    return tokens;
}

function renderHighlightedCode(content, language, theme) {
    const source = String(content || "");
    if (!source || source.length > CODE_HIGHLIGHT_MAX_CHARS) return source;
    let tokens;
    try {
        tokens = tokenizeCodeCached(source, language);
    } catch {
        return source;
    }
    return tokens.map((token, index) => {
        const color = CODE_TOKEN_COLORS[token.type];
        if (!color) return React.createElement(React.Fragment, { key: `t:${index}` }, token.text);
        return React.createElement("span", {
            key: `t:${index}`,
            className: `ps-code-token is-${token.type}`,
            style: { color: resolveColor(theme, color) || undefined },
        }, token.text);
    });
}

// ── Mermaid diagrams ──────────────────────────────────────────────────────
// mermaid is ~2MB, so it is imported DYNAMICALLY: vite splits it into its own
// chunk that is fetched only when a transcript actually contains a ```mermaid
// fence. A failed parse (very common while a diagram is still streaming in)
// falls back to the highlighted source rather than an error box.

let mermaidModulePromise = null;

function loadMermaid() {
    if (!mermaidModulePromise) {
        mermaidModulePromise = import("mermaid")
            .then((module) => module.default || module)
            .catch((error) => {
                mermaidModulePromise = null;
                throw error;
            });
    }
    return mermaidModulePromise;
}

// initialize() must run per render, not once at import: the module promise is
// cached, so configuring the palette only on first load left every diagram
// frozen on whichever theme happened to be active when mermaid loaded (a
// dark->light switch kept rendering dark diagrams until a reload).
function configureMermaid(mermaid, light) {
    mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: light ? "default" : "dark",
        fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif",
    });
    return mermaid;
}

let mermaidRenderSeq = 0;

// mermaid.render() is NOT re-entrant: it stages each diagram through shared
// internal state, so two blocks in one message racing each other leaves one
// of them unrendered (whichever lost the race falls back to source). Renders
// are therefore serialized through a promise chain.
let mermaidRenderQueue = Promise.resolve();

function queueMermaidRender(task) {
    const run = mermaidRenderQueue.then(task, task);
    mermaidRenderQueue = run.then(() => undefined, () => undefined);
    return run;
}

function MermaidDiagram({ code, theme, fallback }) {
    const [svg, setSvg] = React.useState(null);
    const [failed, setFailed] = React.useState(false);
    const [errorText, setErrorText] = React.useState("");
    const light = React.useMemo(() => isThemeLight(theme), [theme]);

    React.useEffect(() => {
        let active = true;
        const source = String(code || "").trim();
        if (!source) return undefined;
        setFailed(false);
        loadMermaid()
            .then((mermaid) => queueMermaidRender(async () => {
                if (!active) return;
                configureMermaid(mermaid, light);
                mermaidRenderSeq += 1;
                const id = `ps-mermaid-${mermaidRenderSeq}`;
                // parse() first so a half-streamed diagram fails cheaply and
                // without mermaid injecting an error graphic into the DOM.
                await mermaid.parse(source);
                const { svg: rendered } = await mermaid.render(id, source);
                if (active) setSvg(rendered);
            }))
            .catch((error) => {
                if (active) { setSvg(null); setFailed(true); setErrorText(String(error?.message || error)); }
            });
        return () => { active = false; };
    }, [code, light]);

    if (svg && !failed) {
        return React.createElement("div", {
            className: "ps-mermaid",
            // mermaid output is generated from the diagram source with
            // securityLevel "strict" (HTML labels off, scripts stripped).
            dangerouslySetInnerHTML: { __html: svg },
        });
    }
    // A diagram mermaid cannot parse falls back to its source WITH the
    // reason: silently showing code left "why didn't this render?" a mystery.
    if (failed && errorText) {
        return React.createElement("div", { className: "ps-mermaid-failed" },
            React.createElement("div", { className: "ps-mermaid-error" },
                `Diagram could not be rendered — ${String(errorText).split("\n")[0]}`),
            fallback);
    }
    return fallback;
}

function renderInlineMarkdown(source, theme, keyPrefix = "md") {
    const tokens = tokenizeInlineMarkdown(source);
    return tokens.map((token, index) => {
        const key = `${keyPrefix}:${index}`;
        // The shared decorator appends the host's download hint as plain text
        // right after the artifact link; the portal drops it.
        if (index > 0 && tokens[index - 1]?.type === "link" && parseArtifactHref(tokens[index - 1]?.href)) {
            const stripped = stripArtifactDownloadHint(token.text || "");
            if (!stripped) return null;
            if (stripped !== token.text) token = { ...token, text: stripped };
        }
        if (token.type === "code") {
            return React.createElement("code", { key, className: "ps-md-inline-code" }, token.text);
        }
        if (token.type === "strong") {
            return React.createElement("strong", { key, className: "ps-md-strong" }, renderInlineMarkdown(token.text, theme, `${key}:strong`));
        }
        if (token.type === "em") {
            return React.createElement("em", { key, className: "ps-md-em" }, renderInlineMarkdown(token.text, theme, `${key}:em`));
        }
        if (token.type === "link") {
            const artifactRef = parseArtifactHref(token.href);
            if (artifactRef) {
                return React.createElement(ArtifactLink, { key, artifactRef });
            }
            // Only http(s) becomes a navigable anchor. Anything else — an
            // unknown scheme, or a malformed href from a bad transform — would
            // resolve RELATIVE to the portal and navigate the SPA away on
            // click, losing all session state. Render it as inert text instead.
            if (!/^https?:\/\//i.test(String(token.href || "").trim())) {
                return React.createElement("span", {
                    key,
                    style: { color: resolveColor(theme, "cyan") },
                }, token.text);
            }
            return React.createElement("a", {
                key,
                className: "ps-md-link",
                href: token.href,
                target: "_blank",
                rel: "noreferrer",
                style: { color: resolveColor(theme, "cyan") },
            }, token.text);
        }
        return React.createElement(React.Fragment, { key }, token.text);
    });
}

function buildTableColumnLabels(headerRows = [], columnCount = 0) {
    return Array.from({ length: columnCount }, (_, columnIndex) => {
        const label = (Array.isArray(headerRows) ? headerRows : [])
            .map((row) => normalizeTableCellText(row?.[columnIndex] || ""))
            .filter(Boolean)
            .join(" / ");
        return label || null;
    });
}

function isMarkdownSpecialLine(line = "", nextLine = "") {
    const value = String(line || "");
    return /^\s*#{1,6}\s+/.test(value)
        || /^\s*>/.test(value)
        || /^\s*([-*]|\d+\.)\s+/.test(value)
        || /^\s*```/.test(value)
        || (value.includes("|") && /^\s*\|?[\s:-]+(?:\|[\s:-]+)+\|?\s*$/.test(String(nextLine || "")));
}

function splitMarkdownTableRow(line = "") {
    const trimmed = String(line || "").trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((cell) => cell.trim());
}

function parseMarkdownBlocks(source = "") {
    const text = String(source || "").replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const blocks = [];

    for (let index = 0; index < lines.length;) {
        const line = lines[index];
        const trimmed = line.trim();

        if (!trimmed) {
            index += 1;
            continue;
        }

        const fenceMatch = /^```(\S*)\s*$/.exec(trimmed);
        if (fenceMatch) {
            const language = fenceMatch[1] || "";
            const codeLines = [];
            index += 1;
            while (index < lines.length && !/^```/.test(lines[index].trim())) {
                codeLines.push(lines[index]);
                index += 1;
            }
            if (index < lines.length) index += 1;
            blocks.push({ type: "code", language, content: codeLines.join("\n") });
            continue;
        }

        const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
        if (headingMatch) {
            blocks.push({ type: "heading", level: headingMatch[1].length, text: headingMatch[2].trim() });
            index += 1;
            continue;
        }

        if (line.includes("|") && index + 1 < lines.length && /^\s*\|?[\s:-]+(?:\|[\s:-]+)+\|?\s*$/.test(lines[index + 1].trim())) {
            const header = splitMarkdownTableRow(line);
            index += 2;
            const rows = [];
            while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
                rows.push(splitMarkdownTableRow(lines[index]));
                index += 1;
            }
            blocks.push({ type: "table", header, rows });
            continue;
        }

        if (/^\s*>/.test(line)) {
            const quoteLines = [];
            while (index < lines.length && /^\s*>/.test(lines[index])) {
                quoteLines.push(lines[index].replace(/^\s*>\s?/, ""));
                index += 1;
            }
            blocks.push({ type: "blockquote", text: quoteLines.join("\n").trim() });
            continue;
        }

        const listMatch = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
        if (listMatch) {
            const ordered = /\d+\./.test(listMatch[2]);
            const items = [];
            while (index < lines.length) {
                const current = lines[index];
                const itemMatch = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(current);
                if (!itemMatch || /\d+\./.test(itemMatch[2]) !== ordered) break;
                const itemLines = [itemMatch[3].trim()];
                index += 1;
                while (
                    index < lines.length
                    && lines[index].trim()
                    && !/^(\s*)([-*]|\d+\.)\s+/.test(lines[index])
                    && !isMarkdownSpecialLine(lines[index], lines[index + 1] || "")
                ) {
                    itemLines.push(lines[index].trim());
                    index += 1;
                }
                items.push(itemLines.join(" "));
                if (!lines[index]?.trim()) break;
            }
            blocks.push({ type: "list", ordered, items });
            continue;
        }

        const paragraphLines = [line.trim()];
        index += 1;
        while (
            index < lines.length
            && lines[index].trim()
            && !isMarkdownSpecialLine(lines[index], lines[index + 1] || "")
        ) {
            paragraphLines.push(lines[index].trim());
            index += 1;
        }
        blocks.push({ type: "paragraph", text: paragraphLines.join(" ") });
    }

    return blocks;
}

function MarkdownPreviewContent({ content, theme }) {
    const blocks = React.useMemo(() => parseMarkdownBlocks(content), [content]);
    if (blocks.length === 0) {
        return React.createElement("div", { className: "ps-empty-state" }, "No preview content.");
    }
    return React.createElement("div", { className: "ps-markdown-preview" },
        blocks.map((block, index) => {
            if (block.type === "heading") {
                return React.createElement("div", {
                    key: `block:${index}`,
                    className: `ps-md-heading is-h${block.level}`,
                }, renderInlineMarkdown(block.text, theme, `heading:${index}`));
            }
            if (block.type === "code") {
                const isDiff = isDiffLanguage(block.language);
                const codeSection = React.createElement("section", {
                    key: `block:${index}`,
                    className: `ps-md-code-block${isDiff ? " is-diff" : ""}`,
                },
                    React.createElement("div", { className: "ps-md-code-header" }, block.language || "text"),
                    React.createElement("pre", { className: "ps-md-code-pre" },
                        React.createElement("code", null, isDiff
                            ? renderDiffCode(block.content, theme)
                            : renderHighlightedCode(block.content, block.language, theme))));
                if (isMermaidLanguage(block.language)) {
                    return React.createElement(MermaidDiagram, {
                        key: `block:${index}`,
                        code: block.content,
                        theme,
                        fallback: codeSection,
                    });
                }
                return codeSection;
            }
            if (block.type === "blockquote") {
                return React.createElement("blockquote", { key: `block:${index}`, className: "ps-md-quote" },
                    renderInlineMarkdown(block.text, theme, `quote:${index}`));
            }
            if (block.type === "list") {
                const ListTag = block.ordered ? "ol" : "ul";
                return React.createElement(ListTag, {
                    key: `block:${index}`,
                    className: `ps-md-list${block.ordered ? " is-ordered" : ""}`,
                }, block.items.map((item, itemIndex) => React.createElement("li", {
                    key: `item:${itemIndex}`,
                    className: "ps-md-list-item",
                }, renderInlineMarkdown(item, theme, `list:${index}:${itemIndex}`))));
            }
            if (block.type === "table") {
                const columnCount = Math.max(block.header.length || 0, ...block.rows.map((row) => row.length));
                // Wrap cells by default. Only fall back to horizontal scroll
                // when there are so many columns that wrapping would crush
                // every cell (>6 columns is the practical readability cliff
                // on phones).
                const fitToWidth = columnCount > 0 && columnCount <= 6;
                // Default: let the browser's auto-table-layout do column
                // sizing under the fit-content constraint — that handles
                // short / uniform tables well. When one column has long
                // prose (e.g. a Mechanism / Description column), auto-layout
                // squeezes the rigid columns; computeFitWidthColumnLayout
                // detects that case, picks a flex column, and assigns
                // explicit widths so the rigid columns hold their
                // content-fit width and the flex column wraps to absorb the
                // remainder.
                const layout = fitToWidth
                    ? computeFitWidthColumnLayout([block.header, ...block.rows])
                    : null;
                const hasFlexColumn = !!layout;
                const flexIndex = layout ? layout.flexIndex : -1;
                const cellClass = (cellIndex) => (cellIndex === flexIndex ? "is-flex-column" : null);
                const columnLabels = buildTableColumnLabels([block.header], columnCount);
                const tableClass = `ps-md-table${fitToWidth ? " is-fit-width" : ""}${hasFlexColumn ? " has-flex-column" : ""}`;
                const wrapClass = `ps-md-table-wrap${fitToWidth ? " is-fit-width" : ""}${hasFlexColumn ? " has-flex-column" : ""}`;
                return React.createElement("div", {
                    key: `block:${index}`,
                    className: wrapClass,
                },
                    React.createElement("table", {
                        className: tableClass,
                        style: layout?.minWidth ? { "--ps-table-min-width": layout.minWidth } : undefined,
                    },
                        layout
                            ? React.createElement("colgroup", null,
                                layout.widths.map((width, columnIndex) => React.createElement("col", {
                                    key: `col:${columnIndex}`,
                                    className: cellClass(columnIndex) || undefined,
                                    style: { width },
                                })))
                            : null,
                        React.createElement("thead", null,
                            React.createElement("tr", null,
                                block.header.map((cell, cellIndex) => React.createElement("th", {
                                    key: `head:${cellIndex}`,
                                    className: cellClass(cellIndex) || undefined,
                                },
                                    renderInlineMarkdown(cell, theme, `table:${index}:head:${cellIndex}`))))),
                        React.createElement("tbody", null,
                            block.rows.map((row, rowIndex) => React.createElement("tr", { key: `row:${rowIndex}` },
                                row.map((cell, cellIndex) => React.createElement("td", {
                                    key: `cell:${rowIndex}:${cellIndex}`,
                                    className: cellClass(cellIndex) || undefined,
                                    "data-label": columnLabels[cellIndex] || undefined,
                                },
                                    React.createElement("span", { className: "ps-table-cell-value" },
                                        renderInlineMarkdown(cell, theme, `table:${index}:${rowIndex}:${cellIndex}`)))))))));
            }
            return React.createElement("p", { key: `block:${index}`, className: "ps-md-paragraph" },
                renderInlineMarkdown(block.text, theme, `para:${index}`));
        }));
}

/**
 * Preview panel for pre-rendered content (diff, highlighted code).
 *
 * Shares MarkdownPreviewPanel's scroll wiring rather than being a plain
 * overflow:auto div: without the pane hookup the keyboard scroll commands
 * have nothing to drive, so these previews could only ever be scrolled with
 * the mouse — the global key handler swallows the arrows before the browser
 * would scroll them natively.
 */
function RenderedPreviewPanel({ controller, title, color, focused, scrollOffset = 0, paneKey, theme, className = "", focusRegion = null, children }) {
    const ref = React.useRef(null);
    const onScroll = usePanePixelScroll(ref, scrollOffset, paneKey, controller);
    // Mouse only. On touch this fired on every tap, and setFocus runs the
    // region through normalizeFocusRegion, which rewrites a region missing
    // from the current layout to order[0] — so tapping the chat on a phone
    // was silently reassigning focus to the inspector and jumping to the
    // artifact list. Keyboard scroll targeting is meaningless on touch anyway.
    const claimFocus = React.useCallback(() => {
        const region = focusRegionForPaneKey(paneKey, focusRegion);
        if (region && controller?.setFocus) controller.setFocus(region);
    }, [controller, paneKey, focusRegion]);

    return React.createElement(Panel, { title, color, focused, theme },
        React.createElement("div", {
            ref,
            className: `ps-scroll-panel is-preview ${className}`.trim(),
            onScroll,
            onMouseDown: claimFocus,
        }, children));
}

function MarkdownPreviewPanel({ controller, title, color, focused, scrollOffset = 0, paneKey, theme, content, focusRegion = null }) {
    const claimMarkdownFocus = React.useCallback(() => {
        const region = focusRegionForPaneKey(paneKey, focusRegion);
        if (region && controller?.setFocus) controller.setFocus(region);
    }, [controller, paneKey, focusRegion]);
    const ref = React.useRef(null);
    const onScroll = usePanePixelScroll(ref, scrollOffset, paneKey, controller);

    return React.createElement(Panel, { title, color, focused, theme },
        React.createElement("div", {
            ref,
            className: "ps-scroll-panel ps-markdown-scroll",
            onScroll,
            onMouseDown: claimMarkdownFocus,
        }, React.createElement(MarkdownPreviewContent, { content, theme })));
}

function formatArtifactPreviewBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return "Unknown size";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) {
        const kb = bytes / 1024;
        return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
    }
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function BinaryArtifactPreviewPanel({ title, color, focused, theme, filename, contentType, sizeBytes, source, uploadedAt, controller = null, sessionId = null }) {
    const meta = [];
    if (contentType) meta.push(contentType);
    if (sizeBytes != null) meta.push(formatArtifactPreviewBytes(sizeBytes));
    if (source) meta.push(source);
    const uploadedLabel = uploadedAt
        ? new Date(uploadedAt).toLocaleString(undefined, {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
        })
        : "";

    // Images render inline (authenticated fetch → object URL). Other binary
    // types keep the download-only card.
    //
    // SVG goes through the SAME object-URL <img> path rather than being
    // inlined as markup: an artifact is untrusted content, and <img> does not
    // execute script inside an SVG the way inline markup would.
    const isRasterImage = IMAGE_CONTENT_TYPE_RE.test(String(contentType || ""))
        || IMAGE_FILENAME_RE.test(String(filename || ""));
    const [imageUrl, setImageUrl] = React.useState(null);
    // The same name written again (or deleted) reads the image again.
    const thumbRev = useArtifactThumbRevision(sessionId, filename ? [filename] : []);
    React.useEffect(() => {
        setImageUrl(null);
        if (!isRasterImage || !controller || !sessionId || !filename) return undefined;
        let cancelled = false;
        fetchArtifactObjectUrl(controller, sessionId, filename)
            .then((url) => { if (!cancelled) setImageUrl(url); })
            .catch(() => { if (!cancelled) setImageUrl("error"); });
        return () => { cancelled = true; };
    }, [isRasterImage, controller, sessionId, filename, thumbRev]);

    return React.createElement(Panel, { title, color, focused, theme },
        React.createElement("div", { className: "ps-binary-preview-card" },
            React.createElement("div", { className: "ps-binary-preview-kicker" }, isRasterImage ? "Image artifact" : "Binary artifact"),
            React.createElement("h3", { className: "ps-binary-preview-title" }, filename || "Artifact"),
            meta.length > 0
                ? React.createElement("div", { className: "ps-binary-preview-meta" }, meta.join("  •  "))
                : null,
            uploadedLabel
                ? React.createElement("div", { className: "ps-binary-preview-time" }, `Uploaded ${uploadedLabel}`)
                : null,
            isRasterImage && imageUrl && imageUrl !== "error"
                ? React.createElement("img", {
                    className: "ps-binary-preview-image",
                    src: imageUrl,
                    alt: filename || "artifact image",
                    // Click-through goes to the artifact deep link, NOT to the
                    // blob URL. A blob: document opened at top level runs at
                    // the portal's own origin, and IMAGE_FILENAME_RE admits
                    // .svg — an SVG is a scriptable document, so opening one
                    // that way would execute artifact-authored script with
                    // access to the signed-in user's token. Rendering it in
                    // <img> (below) is safe; navigating to it is not.
                    onClick: () => {
                        const target = buildArtifactLinkUrl(sessionId, filename);
                        if (!target) return;
                        try { window.open(target, "_blank", "noopener"); } catch { /* popup blocked */ }
                    },
                })
                : React.createElement("p", { className: "ps-binary-preview-copy" },
                    isRasterImage
                        ? (imageUrl === "error" ? "Could not load the image preview. Use Download to save the file." : "Loading image preview…")
                        : "Preview is intentionally disabled for non-text artifacts in the browser workspace. Use Download to save the file and open it in the default app.")));
}

/**
 * Full-fidelity HTML artifact preview.
 *
 * Two things make this different from every other preview branch:
 *
 * 1. It renders from the DOWNLOAD stream, not `previewContent`. The text
 *    preview pipeline truncates at FILE_PREVIEW_CHAR_LIMIT (200k chars), so a
 *    real agent-built dashboard is routinely cut off mid-document. "Full
 *    fidelity" has to mean all of the bytes.
 *
 * 2. The document runs its own scripts, inside a sandbox with NO
 *    `allow-same-origin`. That combination is the whole security model here:
 *    blob: URLs inherit the origin of whoever created them, so withholding
 *    allow-same-origin is what forces the frame into an opaque origin. The
 *    artifact's tooltips, SVG interactions and layout scripts all work; its
 *    script cannot read the portal's localStorage, cookies, bearer token, or
 *    reach across into the parent DOM. Popups are allowed so external links
 *    still work; forms and top-level navigation are not.
 */
/**
 * Re-run a rendered artifact's layout when the frame's width changes.
 *
 * Agent-authored HTML routinely computes geometry ONCE at load — this
 * dashboard measures the container and writes absolute SVG coordinates, with
 * no resize listener anywhere in it. Widening the pane reflowed its CSS grid
 * (media queries need no script) but left the graph drawn for the old width,
 * with three columns stacked on top of each other.
 *
 * Nothing can be fixed from out here: the frame is deliberately opaque-origin,
 * so we cannot call into it, read its scroll position, or re-run its init. The
 * one lever that works from outside is making the document load again at the
 * new size — a remount, which re-executes the same blob with no refetch.
 *
 * So: debounce until the drag settles, ignore trivial jitter, and never fire
 * on the initial measurement. That costs one reload per resize gesture, and it
 * does lose scroll position — unavoidable across an opaque origin, and the
 * alternative is a picture that is simply wrong at the size the user chose.
 */
const HTML_PREVIEW_RESIZE_SETTLE_MS = 260;
// Comfortably wider than a scrollbar. A reload changes the document's height,
// which can add or remove the frame's vertical scrollbar, which changes the
// host's width by ~15px — enough to clear a smaller threshold and schedule
// another reload, which toggles the scrollbar back. That loop is what made the
// panel appear to redraw continuously; measuring against the last COMMITTED
// width (below) closes it, and the wider band keeps it shut.
const HTML_PREVIEW_RESIZE_MIN_DELTA_PX = 28;

/**
 * Reload the rendered frame when the pane's width settles, double-buffered.
 *
 * Two rules keep this from being visible:
 *
 *  - Compare against the width the CURRENT document was rendered at, not the
 *    last width observed. Otherwise every intermediate measurement becomes a
 *    new baseline and the scrollbar feedback loop above never terminates.
 *  - Load the replacement behind the one on screen and swap on its `load`
 *    event. A remounted iframe is blank while it loads, and a blank frame
 *    paints its background — white, so a light-assuming document is readable —
 *    which is exactly the flash. Nothing is ever swapped in unpainted.
 *
 * Returns the two nonces the caller renders: `live` is on screen, `pending` is
 * loading behind it. Both use the same element key across promotion so React
 * reuses the element instead of remounting it (which would reload it again).
 */
function useHtmlPreviewReload(elementRef, enabled, resetKey, relayoutKey) {
    const [live, setLive] = React.useState(null);
    const [pending, setPending] = React.useState(0);
    const committedWidthRef = React.useRef(null);
    const nonceRef = React.useRef(0);

    // A different artifact is a different document: drop what is on screen and
    // stage the new one, so the old page is never shown under a new title.
    React.useEffect(() => {
        committedWidthRef.current = null;
        nonceRef.current += 1;
        setLive(null);
        setPending(nonceRef.current);
    }, [resetKey]);

    // Zoom changes the frame's LAYOUT width (see the width/transform pair in
    // the stylesheet), so a document that computed its geometry once is just
    // as stale after zooming as after a drag. Stage a replacement — but keep
    // the current one on screen, unlike resetKey above, because this is the
    // same document at a new size rather than a different one.
    const firstRelayout = React.useRef(true);
    React.useEffect(() => {
        if (firstRelayout.current) { firstRelayout.current = false; return; }
        if (!enabled) return;
        committedWidthRef.current = null;
        nonceRef.current += 1;
        setPending(nonceRef.current);
    }, [relayoutKey, enabled]);

    React.useEffect(() => {
        const node = elementRef.current;
        if (!enabled || !node || typeof ResizeObserver === "undefined") return undefined;
        let timer = null;
        const observer = new ResizeObserver((entries) => {
            const width = Math.round(entries[0]?.contentRect?.width || 0);
            if (!width) return;
            if (committedWidthRef.current === null) {
                committedWidthRef.current = width;
                return;
            }
            if (Math.abs(width - committedWidthRef.current) < HTML_PREVIEW_RESIZE_MIN_DELTA_PX) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                // Commit the width as of the moment we decide to reload, so the
                // next comparison is against what the new document will render
                // at rather than against a mid-drag sample.
                committedWidthRef.current = Math.round(node.getBoundingClientRect().width) || width;
                nonceRef.current += 1;
                setPending(nonceRef.current);
            }, HTML_PREVIEW_RESIZE_SETTLE_MS);
        });
        observer.observe(node);
        return () => {
            if (timer) clearTimeout(timer);
            observer.disconnect();
        };
    }, [elementRef, enabled]);

    // `load` means the document finished loading, NOT that it finished
    // painting. Promoting on the load event alone swapped in a frame the
    // compositor had not drawn yet, so the white background showed through for
    // a beat. Two frames of slack is enough for the paint to land, and it is
    // invisible next to the reload it follows.
    const promote = React.useCallback((nonce) => {
        const swap = () => {
            setPending((current) => (current === nonce ? null : current));
            setLive((current) => (current === nonce ? current : nonce));
        };
        if (typeof requestAnimationFrame !== "function") { swap(); return; }
        requestAnimationFrame(() => requestAnimationFrame(swap));
    }, []);

    return { live, pending, promote };
}

/**
 * Width the frame LAYS OUT at while fitting, before being scaled down.
 *
 * It has to be a constant: the frame is sandboxed without `allow-same-origin`,
 * so the document's real content width is unreadable from here — there is no
 * contentDocument to measure. 1024 is the width a fixed-layout page is most
 * likely to have been written for, and a responsive one reflows to it happily.
 */
const HTML_PREVIEW_FIT_LAYOUT_WIDTH_PX = 1024;

/** Fit-to-width switch. Rendered by whichever surface owns the artifact bar. */
function HtmlFitWidthToggle({ fitWidth, setFitWidth }) {
    return React.createElement(IconButton, {
        icon: fitWidth ? "1:1" : "⤢",
        label: fitWidth ? "Actual size" : "Fit page to width",
        active: fitWidth,
        onClick: () => setFitWidth(!fitWidth),
    });
}

const HTML_ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/**
 * Zoom for the rendered artifact ONLY.
 *
 * Browser zoom scales the entire workspace — the session list and the
 * transcript along with it — when the thing you actually wanted to read
 * larger is one dense chart. This moves the artifact and leaves the interface
 * around it alone.
 */
function HtmlZoomControl({ zoom, setZoom }) {
    const step = (direction) => {
        const index = HTML_ZOOM_STEPS.findIndex((value) => Math.abs(value - zoom) < 0.005);
        const from = index === -1 ? HTML_ZOOM_STEPS.indexOf(1) : index;
        const next = HTML_ZOOM_STEPS[Math.min(HTML_ZOOM_STEPS.length - 1, Math.max(0, from + direction))];
        setZoom(next);
    };
    return React.createElement("span", { className: "ps-html-zoom", role: "group", "aria-label": "Artifact zoom" },
        React.createElement("button", {
            type: "button",
            className: "ps-html-zoom-btn",
            onClick: () => step(-1),
            disabled: zoom <= HTML_ZOOM_STEPS[0] + 0.001,
            title: "Zoom out (artifact only)",
            "aria-label": "Zoom out",
        }, "−"),
        // Doubles as reset — the fastest way back from an exploratory zoom.
        React.createElement("button", {
            type: "button",
            className: "ps-html-zoom-level",
            onClick: () => setZoom(1),
            title: "Reset zoom to 100%",
            "aria-label": `Zoom ${Math.round(zoom * 100)} percent, click to reset`,
        }, `${Math.round(zoom * 100)}%`),
        React.createElement("button", {
            type: "button",
            className: "ps-html-zoom-btn",
            onClick: () => step(1),
            disabled: zoom >= HTML_ZOOM_STEPS[HTML_ZOOM_STEPS.length - 1] - 0.001,
            title: "Zoom in (artifact only)",
            "aria-label": "Zoom in",
        }, "+"));
}

/** Rendered-page vs. HTML-source switch. Shared by the Files tab and the reader. */
function HtmlViewModeToggle({ mode, setMode }) {
    return React.createElement("span", {
        className: "ps-html-preview-modes",
        role: "group",
        "aria-label": "Preview mode",
    }, ["rendered", "source"].map((value) => React.createElement("button", {
        key: value,
        type: "button",
        className: `ps-html-preview-mode${mode === value ? " is-active" : ""}`,
        "aria-pressed": mode === value,
        onClick: () => setMode(value),
    }, value === "rendered" ? "Rendered" : "Source")));
}

function useElementBox(ref) {
    const [box, setBox] = React.useState({ width: 0, height: 0 });
    React.useLayoutEffect(() => {
        const node = ref.current;
        if (!node || typeof ResizeObserver === "undefined") return undefined;
        const update = () => {
            const rect = node.getBoundingClientRect();
            setBox((current) => {
                const width = Math.round(rect.width) || 0;
                const height = Math.round(rect.height) || 0;
                return current.width === width && current.height === height
                    ? current
                    : { width, height };
            });
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(node);
        return () => observer.disconnect();
    }, [ref]);
    return box;
}

// A canvas link opens in a new tab, never in the canvas frame: a page loaded
// there would stand in the canvas's place, and the frame's bridges (canvas-ws,
// canvas-kv, actions) answer by frame. Runs on window, after the page's own
// click handlers, and leaves "#" links, targets and downloads alone.
const CANVAS_LINK_GUARD = `<script>addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href],area[href]');if(!a||e.defaultPrevented||a.hasAttribute('download'))return;var h=a.getAttribute('href')||'';if(!h||h.charAt(0)==='#'||/^javascript:/i.test(h))return;var t=a.getAttribute('target');if(t&&t!=='_self')return;e.preventDefault();try{window.open(new URL(h,document.baseURI).href,'_blank','noopener')}catch(x){}});</script>`;

// The canvas document's own answer channel (review CANVAS-1). Before any of the
// page's scripts run, the document hands the portal one end of a MessageChannel;
// the portal sends the bridges' answers and later events (canvas-ws, canvas-kv)
// through it, and this script delivers each to the page as a window "message"
// event, as before. The port belongs to this document: once the frame moves to
// another page, the port goes with the old document and nothing reaches the new
// page. A frame's window object outlives its navigation, so a reply posted to the
// window could land on the page the canvas moved to.
const CANVAS_ANSWER_PORT = `<script>(function(){try{var c=new MessageChannel();c.port1.onmessage=function(e){var m=e.data||{};var init={data:m.data,origin:typeof m.origin==='string'?m.origin:''};try{init.source=parent}catch(x){}var ev;try{ev=new MessageEvent('message',init)}catch(x){delete init.source;ev=new MessageEvent('message',init)}dispatchEvent(ev)};c.port1.start();parent.postMessage({type:'canvas-answer-port'},'*',[c.port2])}catch(x){}})();</script>`;

// A pinch on a canvas zooms the canvas, not the page. Inside the frame the
// browser's own pinch is switched off and the two fingers are reported to the
// portal, which magnifies the frame within its box. A page that handles two
// fingers itself (it calls preventDefault) keeps them.
const CANVAS_PINCH_BRIDGE = `<style>html{touch-action:pan-x pan-y}</style><script>(function(){var on=false;function at(e){var a=e.touches[0],b=e.touches[1];return{x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2,d:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)}}function post(m){try{parent.postMessage(m,'*')}catch(x){}}addEventListener('touchstart',function(e){if(e.touches.length===2&&!e.defaultPrevented){on=true;var p=at(e);post({type:'canvas-pinch',phase:'start',x:p.x,y:p.y,d:p.d,t:performance.timeOrigin+performance.now()})}},{passive:true});addEventListener('touchmove',function(e){if(!on||e.touches.length!==2||e.defaultPrevented)return;var p=at(e);post({type:'canvas-pinch',phase:'move',x:p.x,y:p.y,d:p.d,t:performance.timeOrigin+performance.now()})},{passive:true});function end(e){if(on&&e.touches.length<2){on=false;post({type:'canvas-pinch',phase:'end'})}}addEventListener('touchend',end,{passive:true});addEventListener('touchcancel',end,{passive:true});addEventListener('gesturestart',function(e){e.preventDefault()});addEventListener('gesturechange',function(e){e.preventDefault()})})();</script>`;
const CANVAS_PINCH_MAX = 5;
// The "two fingers to move" hint shows once per page load, on the first zoom.
let canvasPanHintShown = false;

// A phone's HTML artifact preview reports two fingers to the portal, so a
// two-finger swipe over the page moves Back and Forward as it does
// everywhere else. Unlike the canvas bridge it changes nothing in the page:
// the browser's own pinch and scrolling stay as they were, and a page that
// handles two fingers itself (it calls preventDefault) keeps them.
const ARTIFACT_TOUCH_BRIDGE = `<script>(function(){var on=false;function at(e){var a=e.touches[0],b=e.touches[1];return{x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2,d:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)}}function post(m){try{parent.postMessage(m,'*')}catch(x){}}addEventListener('touchstart',function(e){if(e.touches.length===2&&!e.defaultPrevented){on=true;var p=at(e);post({type:'artifact-touch',phase:'start',x:p.x,y:p.y,d:p.d})}else if(on&&e.touches.length>2){on=false;post({type:'artifact-touch',phase:'cancel'})}},{passive:true});addEventListener('touchmove',function(e){if(!on||e.touches.length!==2||e.defaultPrevented)return;var p=at(e);post({type:'artifact-touch',phase:'move',x:p.x,y:p.y,d:p.d})},{passive:true});function end(e){if(on&&e.touches.length<2){on=false;post({type:'artifact-touch',phase:'end'})}}addEventListener('touchend',end,{passive:true});addEventListener('touchcancel',function(){if(on){on=false;post({type:'artifact-touch',phase:'cancel'})}},{passive:true})})();</script>`;

/**
 * Two fingers reported by a phone's HTML artifact preview frame become the
 * portal's two-finger swipe. Only the frame's own messages count, a gesture
 * is classified once (a pinch or a scroll is left to the page), and leaving
 * the preview cancels a swipe in progress.
 */
function useArtifactTouchSwipe(enabled, frameHostRef) {
    React.useEffect(() => {
        if (!enabled || typeof window === "undefined") return undefined;
        let gesture = null;
        const toPage = (frame, x, y) => {
            const rect = frame.getBoundingClientRect();
            // The frame may be scaled to fit the pane or zoomed: its client
            // coordinates are in its own layout pixels.
            const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
            return { x: rect.left + x * scale, y: rect.top + y * scale, scale };
        };
        const swipe = (phase, extra = {}) => window.dispatchEvent(new CustomEvent(TWO_FINGER_SWIPE_EVENT, { detail: { phase, gesture: gesture?.id, surface: frameHostRef.current, ...extra } }));
        const onMessage = (event) => {
            const payload = event.data;
            if (!payload || payload.type !== "artifact-touch") return;
            const host = frameHostRef.current;
            const frame = host ? [...host.querySelectorAll("iframe.ps-html-preview-frame:not(.is-staging)")].find((el) => el.contentWindow === event.source) : null;
            if (!frame) return;
            if (payload.phase === "start") {
                if (gesture?.mode === "swipe") swipe("cancel");
                gesture = null;
                if (!["x", "y", "d"].every((key) => Number.isFinite(Number(payload[key])))) return;
                const p = toPage(frame, Number(payload.x), Number(payload.y));
                const box = frame.getBoundingClientRect();
                if (p.x < box.left || p.x > box.right || p.y < box.top || p.y > box.bottom) return;
                gesture = { id: {}, mode: null, origin: { x: p.x, y: p.y, d: Number(payload.d) * p.scale } };
                return;
            }
            if (!gesture) return;
            if (payload.phase === "move") {
                if (!["x", "y", "d"].every((key) => Number.isFinite(Number(payload[key])))) return;
                const p = toPage(frame, Number(payload.x), Number(payload.y));
                if (!gesture.mode) {
                    const kind = classifyTwoFinger(p.x - gesture.origin.x, p.y - gesture.origin.y, Number(payload.d) * p.scale - gesture.origin.d);
                    if (!kind) return;
                    if (kind !== "swipe") { gesture = null; return; }
                    gesture.mode = "swipe";
                    swipe("start", { x: gesture.origin.x, y: gesture.origin.y });
                }
                swipe("move", { x: p.x, y: p.y });
                return;
            }
            if (gesture.mode === "swipe") swipe(payload.phase === "end" ? "end" : "cancel");
            gesture = null;
        };
        window.addEventListener("message", onMessage);
        return () => {
            window.removeEventListener("message", onMessage);
            if (gesture?.mode === "swipe") swipe("cancel");
            gesture = null;
        };
    }, [enabled, frameHostRef]);
}

function fetchArtifactHtmlObjectUrl(controller, sessionId, filename, panelKeys = false, linkGuard = false, touchBridge = false) {
    const downloadResponse = controller?.transport?.api?.downloadArtifactResponse;
    if (typeof downloadResponse !== "function") {
        return Promise.reject(new Error("artifact download unavailable"));
    }
    return downloadResponse.call(controller.transport.api, sessionId, filename)
        .then(async (response) => {
            if (!response?.ok) throw new Error(`download failed (${response?.status})`);
            // Re-type the blob explicitly rather than trusting the response's
            // content-type. An artifact stored as application/octet-stream
            // would otherwise make the iframe offer a download instead of
            // rendering, and a missing charset would mojibake UTF-8 content.
            const bytes = await response.arrayBuffer();
            // Only MoA canvases opt into panel navigation; ordinary canvases
            // retain native Tab behavior. A canvas gets the link guard; an
            // artifact preview keeps its exact document bytes, except that a
            // phone's preview reports two fingers for Back and Forward.
            const bridge = (panelKeys ? `<script>window.addEventListener('keydown',function(e){if(e.isTrusted&&!e.altKey&&!e.metaKey&&!e.ctrlKey&&(e.key==='Tab'||e.key==='Escape')){e.preventDefault();e.stopImmediatePropagation();parent.postMessage({type:'moa-panel-key',key:e.key,backwards:e.shiftKey},'*')}},true);</script>` : "")
                + (linkGuard ? CANVAS_ANSWER_PORT + CANVAS_LINK_GUARD + CANVAS_PINCH_BRIDGE : "")
                + (touchBridge ? ARTIFACT_TOUCH_BRIDGE : "");
            let parts = [bytes];
            if (bridge) {
                const html = new TextDecoder().decode(bytes);
                // Keep the doctype first so panel navigation cannot change
                // the canvas from standards mode into quirks mode.
                const prolog = /^(?:\uFEFF|\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0] || "";
                parts = [html.slice(0, prolog.length), bridge, html.slice(prolog.length)];
            }
            return URL.createObjectURL(new Blob(parts, { type: "text/html;charset=utf-8" }));
        });
}

function HtmlArtifactPreviewPanel({
    controller, sessionId, filename, contentType, sizeBytes, theme,
    color = "cyan", focused = false, title = null, chromeless = false,
}) {
    // Mode lives in controller state so the reader pane's header can own the
    // toggle. Inside the Files tab this panel still draws its own.
    const mode = useControllerSelector(controller, (state) => state.files.htmlViewMode || "rendered");
    const setMode = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlViewMode", mode: next });
    }, [controller]);
    const [frameUrl, setFrameUrl] = React.useState(null);
    const [error, setError] = React.useState(null);
    // Measured on the wrapper, not the iframe: an iframe being remounted is
    // briefly absent, and observing an element that disappears would drop the
    // baseline and re-fire on the way back.
    const frameHostRef = React.useRef(null);
    const fitWidth = useControllerSelector(controller, (state) => Boolean(state.files.htmlFitWidth));
    const setFitWidth = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlFitWidth", enabled: next });
    }, [controller]);
    const hostBox = useElementBox(frameHostRef);
    // Only ever scale DOWN. When the pane is already wider than the layout
    // width there is nothing to fit, and blowing the page up to fill it would
    // just make a responsive document coarse.
    const fitScale = fitWidth && hostBox.width > 0 && hostBox.width < HTML_PREVIEW_FIT_LAYOUT_WIDTH_PX
        ? hostBox.width / HTML_PREVIEW_FIT_LAYOUT_WIDTH_PX
        : 1;
    const fitActive = fitScale < 1;
    // Zoom composes with fit rather than competing with it: fit chooses the
    // base scale that shows the whole width, zoom moves from there. At
    // zoom 1 with fit off, neither touches the frame at all.
    const zoom = useControllerSelector(controller, (state) => Number(state.files.htmlZoom) || 1);
    const setZoom = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlZoom", zoom: next });
    }, [controller]);
    const renderScale = fitActive ? fitScale * zoom : zoom;
    // While fitting, the frame's own width is pinned to the layout constant, so
    // a pane resize changes only the SCALE — the document does not need to be
    // reloaded, and reloading would cost the reader their scroll position on
    // something as ordinary as rotating the phone.
    // HTML whose policy does not render (a session that is not loaded or has no known identity mode, or a user session
    // without canvas-scripts permission) is shown as source text, the same as its canvas, and no frame or object URL is
    // made for it.
    const framePolicy = useControllerSelector(controller, (state) => canvasFramePolicy(state?.sessions?.byId?.[sessionId], state?.ui));
    const restricted = !framePolicy.rendered;
    const viewMode = restricted ? "source" : mode;
    const frames = useHtmlPreviewReload(frameHostRef, viewMode === "rendered" && !fitActive, `${sessionId}/${filename}`, zoom);
    // On a phone the page reports two fingers, so Back and Forward work over
    // it too. Desktop previews keep their exact bytes.
    const phone = useMediaQuery(MOBILE_MEDIA_QUERY);
    useArtifactTouchSwipe(phone && viewMode === "rendered", frameHostRef);

    // The object URL is owned by this component — created on mount, revoked on
    // unmount or artifact change. It deliberately does not share the thumbnail
    // LRU: that cache revokes at its cap, which would blank a frame the user
    // is still reading.
    React.useEffect(() => {
        setFrameUrl(null);
        setError(null);
        if (viewMode !== "rendered" || !controller || !sessionId || !filename) return undefined;
        let cancelled = false;
        let created = null;
        fetchArtifactHtmlObjectUrl(controller, sessionId, filename, false, false, phone)
            .then((url) => {
                created = url;
                if (cancelled) {
                    URL.revokeObjectURL(url);
                    return;
                }
                setFrameUrl(url);
            })
            .catch((err) => { if (!cancelled) setError(err?.message || String(err)); });
        return () => {
            cancelled = true;
            if (created) URL.revokeObjectURL(created);
        };
    }, [controller, sessionId, filename, viewMode, phone]);

    const deepLink = buildArtifactLinkUrl(sessionId, filename);
    const actions = chromeless ? null : React.createElement(React.Fragment, null,
        !restricted ? React.createElement(HtmlViewModeToggle, { mode, setMode }) : null,
        viewMode === "rendered"
            ? React.createElement(HtmlFitWidthToggle, { fitWidth, setFitWidth })
            : null,
        viewMode === "rendered"
            ? React.createElement(HtmlZoomControl, { zoom, setZoom })
            : null,
        deepLink
            ? React.createElement(IconButton, {
                icon: "↗",
                label: "Open in a new tab",
                onClick: () => { try { window.open(deepLink, "_blank", "noopener"); } catch { /* popup blocked */ } },
            })
            : null);

    const body = viewMode === "source"
        ? React.createElement(HtmlArtifactSourcePanel, {
            controller, sessionId, filename, theme, notice: restricted ? framePolicy.notice : null, SourceText: HtmlSourceText,
        })
        : error
            ? React.createElement("div", { className: "ps-html-preview-status" },
                React.createElement("p", null, `Could not load ${filename}: ${error}`),
                React.createElement("p", null, "Use Download to save the file and open it locally."))
            : frameUrl
                // Live and pending are rendered together while a reload is in
                // flight; the pending one is offscreen-transparent until its
                // load fires. Keys are `frame:<nonce>` in BOTH roles so
                // promotion is a class change, not a remount — remounting
                // would reload the document we just finished loading.
                ? [frames.live, frames.pending]
                    .filter((nonce, index, all) => nonce !== null && all.indexOf(nonce) === index)
                    .map((nonce) => React.createElement("iframe", {
                        key: `frame:${nonce}`,
                        className: `ps-html-preview-frame${nonce === frames.live ? "" : " is-staging"}`,
                        // A transform does not change the layout box, so the
                        // frame is laid out at the full layout width and a
                        // proportionally TALLER height, then scaled back into
                        // the host. Height in layout px, not %, because a
                        // percentage would resolve against a flex parent whose
                        // definite height is not guaranteed.
                        style: fitActive
                            ? {
                                flex: "none",
                                width: `${HTML_PREVIEW_FIT_LAYOUT_WIDTH_PX}px`,
                                height: `${Math.max(1, Math.round(hostBox.height / renderScale))}px`,
                                transform: `scale(${renderScale})`,
                                transformOrigin: "top left",
                            }
                            // Zoom without fit takes the other route: shrink the
                            // frame's LAYOUT box by the zoom factor and scale it
                            // back up, so the document reflows at the zoomed size
                            // instead of being magnified as a flat picture.
                            : zoom !== 1 && hostBox.width > 0
                                ? {
                                    flex: "none",
                                    width: `${Math.max(1, Math.round(hostBox.width / zoom))}px`,
                                    height: `${Math.max(1, Math.round(hostBox.height / zoom))}px`,
                                    transform: `scale(${zoom})`,
                                    transformOrigin: "top left",
                                }
                                : undefined,
                        src: frameUrl,
                        title: filename || "HTML artifact",
                        // No allow-same-origin — see the block comment above.
                        // A rendered policy carries its sandbox: scripted, or static (no script) for an owner-bound page.
                        sandbox: framePolicy.sandbox,
                        // Opaque origin ≠ "self", so the autoplay policy would
                        // silently mute an interactive artifact (same fix the
                        // canvas frame carries).
                        ...(framePolicy.allow ? { allow: framePolicy.allow } : {}),
                        referrerPolicy: "no-referrer",
                        onLoad: () => frames.promote(nonce),
                    }))
                : React.createElement("div", { className: "ps-html-preview-status" },
                    React.createElement("p", null, `Rendering ${filename}…`),
                    sizeBytes != null
                        ? React.createElement("p", { className: "ps-html-preview-meta" },
                            [contentType, formatArtifactPreviewBytes(sizeBytes)].filter(Boolean).join("  •  "))
                        : null);

    // The measured host wraps the rendered branch only — in Source mode there
    // is no document whose layout could go stale, so nothing observes width.
    const hosted = viewMode === "rendered"
        ? React.createElement("div", {
            ref: frameHostRef,
            // The frame's layout box stays HTML_PREVIEW_FIT_LAYOUT_WIDTH_PX wide
            // while fitting; without clipping, that overflow would hand the host
            // a horizontal scrollbar for content that is already fully visible.
            className: `ps-html-preview-host${fitActive || zoom !== 1 ? " is-fitting" : ""}`,
        }, body)
        : body;

    return React.createElement(Panel, { title, color, focused, theme, actions, className: "ps-html-preview" }, hosted);
}

/**
 * HTML shown as source text. React renders the string (and the highlighter's tokens) as text nodes, so the browser
 * never parses it as markup. Canvases and HTML previews from an unknown-mode session use this instead of a frame.
 */
function HtmlSourceText({ text, theme, notice = null }) {
    return React.createElement("div", { className: "ps-scroll-panel is-preview ps-diff-preview" },
        notice ? React.createElement("p", { className: "ps-html-preview-meta ps-identity-source-notice" }, notice) : null,
        React.createElement("pre", { className: "ps-md-code-pre" },
            React.createElement("code", null, renderHighlightedCode(text, "html", theme))));
}

function isBoxTopLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("┌") && value.endsWith("┐");
}

function isBoxBottomLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("└") && value.endsWith("┘");
}

function isBoxDividerLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("├") && value.endsWith("┤");
}

function isBoxContentLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("│") && value.endsWith("│");
}

function extractCodeFenceLanguage(line) {
    const value = String(lineText(line) || "").trim();
    if (!isBoxTopLine(value)) return "";
    return value
        .slice(1, -1)
        .replace(/^─+/u, "")
        .replace(/─+$/u, "")
        .trim();
}

function extractCodeFenceLine(line) {
    if (line?.kind === "runs" && Array.isArray(line.runs) && line.runs.length >= 3) {
        return String(line.runs[1]?.text || "").replace(/\s+$/u, "");
    }
    const value = lineText(line);
    if (!isBoxContentLine(value)) return String(value || "");
    return String(value)
        .slice(1, -1)
        .replace(/\s+$/u, "");
}

function trimRunsEdgeWhitespace(runs = []) {
    const nextRuns = (runs || []).map((run) => ({ ...run }));
    if (nextRuns.length === 0) return nextRuns;
    nextRuns[0].text = String(nextRuns[0].text || "").replace(/^\s+/, "");
    nextRuns[nextRuns.length - 1].text = String(nextRuns[nextRuns.length - 1].text || "").replace(/\s+$/, "");
    return nextRuns.filter((run, index) => String(run.text || "").length > 0 || nextRuns.length === 1 || index === 0);
}

function extractFramedRuns(line, { fallbackColor = null } = {}) {
    if (line?.kind === "runs" && Array.isArray(line.runs) && line.runs.length >= 3) {
        return trimRunsEdgeWhitespace(line.runs.slice(1, -1));
    }
    const text = lineText(line)
        .replace(/^\s*[┌│]\s?/, "")
        .replace(/\s?[┐│]\s*$/, "")
        .replace(/^─+/, "")
        .replace(/─+$/, "")
        .trim();
    return [{ text, color: fallbackColor }];
}

function splitBoxTableCells(text) {
    const value = String(text || "").trim();
    if (!isBoxContentLine(value)) return [];
    return value
        .slice(1, -1)
        .split("│")
        .map((cell) => cell.trim());
}

function shouldJoinBoxTableFragmentsWithoutSpace(left = "", right = "") {
    const previous = String(left || "").trimEnd();
    const next = String(right || "").trimStart();
    if (!previous || !next) return false;

    const previousChar = previous.slice(-1);
    const nextChar = next[0];

    if (/^[,.;:!?%)\]}>]/u.test(nextChar)) return true;
    if (/^[._/\\-]/u.test(nextChar)) return true;
    if (/[([{<._/\\-]$/u.test(previousChar)) return true;
    if (/\.[A-Za-z0-9]{0,4}$/u.test(previous) && /^[A-Za-z0-9]/u.test(nextChar)) return true;

    return false;
}

export function mergeBoxTableCellFragments(fragments = []) {
    const parts = (Array.isArray(fragments) ? fragments : [fragments])
        .map((fragment) => String(fragment || "").trim())
        .filter(Boolean);
    if (parts.length === 0) return "";

    return parts.slice(1).reduce((merged, fragment) => (
        shouldJoinBoxTableFragmentsWithoutSpace(merged, fragment)
            ? `${merged}${fragment}`
            : `${merged} ${fragment}`
    ), parts[0]);
}

function mergeBoxTableRowGroup(rowGroup = []) {
    const columnCount = Math.max(0, ...rowGroup.map((row) => row.length));
    return Array.from({ length: columnCount }, (_, columnIndex) => mergeBoxTableCellFragments(
        rowGroup
            .map((row) => String(row[columnIndex] || "").trim())
            .filter(Boolean),
    ));
}

function parseStructuredChatBlocks(lines = []) {
    const blocks = [];

    for (let index = 0; index < lines.length;) {
        const currentLine = lines[index];

        if (currentLine?.kind === "nativeTasks") {
            blocks.push({ type: "nativeTasks", group: currentLine.group });
            index += 1;
            continue;
        }
        if (currentLine?.kind === "chatCall" || currentLine?.callPreview !== undefined) {
            const calls = [];
            while (index < lines.length) {
                const line = lines[index];
                if (line?.kind !== "chatCall" && line?.callPreview === undefined) break;
                calls.push(line.callPreview !== undefined
                    ? { ...line, text: line.callPreview, category: "Agent" }
                    : line);
                index += 1;
            }
            blocks.push({ type: "chatCallGroup", groupKey: calls[0]?.callKey, calls });
            continue;
        }

        if (currentLine?.kind === "assistantPreview") {
            blocks.push({ type: "assistantPreview", line: currentLine });
            index += 1;
            continue;
        }

        // Preformatted markup lines (splash art) bypass box/table/card
        // detection entirely and render as one preserve block, so no line
        // ever rewraps or gets reinterpreted as a structured element.
        if (currentLine?.preserve) {
            const variant = currentLine.splashVariant || null;
            const preserveLines = [];
            while (index < lines.length && lines[index]?.preserve && (lines[index].splashVariant || null) === variant) {
                preserveLines.push(lines[index]);
                index += 1;
            }
            blocks.push({ type: "preserve", lines: preserveLines, splashVariant: variant });
            continue;
        }

        // Session turn control: a Stop or Steer transcript item.
        if (currentLine?.kind === "turnControl") {
            blocks.push({ type: "turnControl", control: currentLine.control || {} });
            index += 1;
            continue;
        }

        // A transcript group (an ordinary user message): one element around
        // the message's own blocks, carrying its test id and identity.
        if (currentLine?.kind === "groupStart") {
            const innerLines = [];
            let depth = 1;
            index += 1;
            while (index < lines.length) {
                const kind = lines[index]?.kind;
                if (kind === "groupStart") depth += 1;
                if (kind === "groupEnd" && --depth === 0) break;
                innerLines.push(lines[index]);
                index += 1;
            }
            if (index < lines.length) index += 1;
            blocks.push({
                type: "group",
                group: currentLine.group || "",
                clientMessageIds: Array.isArray(currentLine.clientMessageIds) ? currentLine.clientMessageIds : [],
                blocks: parseStructuredChatBlocks(innerLines),
            });
            continue;
        }
        if (currentLine?.kind === "groupEnd") {
            index += 1;
            continue;
        }

        // Sentinel card bounds emitted by buildMessageCardLines in sentinel
        // mode. The body lines between the bounds are UNWRAPPED, so parse
        // them recursively — box-drawn/markdown tables inside the card
        // become real HTML tables instead of hard-wrapped box art.
        if (currentLine?.kind === "cardStart") {
            const innerLines = [];
            index += 1;
            while (index < lines.length && lines[index]?.kind !== "cardEnd") {
                innerLines.push(lines[index]);
                index += 1;
            }
            if (index < lines.length) index += 1;
            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }
            blocks.push({
                type: "card",
                cardKey: currentLine.cardKey || null,
                headerRuns: Array.isArray(currentLine.runs) ? currentLine.runs : [],
                borderColor: currentLine.borderColor || "gray",
                blocks: parseStructuredChatBlocks(innerLines),
            });
            continue;
        }

        // Sentinel image-attachment line — a user message's image refs. The
        // block component fetches bytes through the authenticated transport
        // (a bare <img src=download-url> cannot carry the Bearer token).
        if (currentLine?.kind === "imageAttachments") {
            blocks.push({
                type: "imageAttachments",
                sessionId: currentLine.sessionId || null,
                attachments: Array.isArray(currentLine.attachments) ? currentLine.attachments : [],
            });
            index += 1;
            continue;
        }

        if (currentLine?.kind === "codeFence") {
            blocks.push({
                type: "code",
                language: currentLine.language || "text",
                content: String(currentLine.content ?? ""),
            });
            index += 1;
            continue;
        }

        // Sentinel markdown-table line emitted by parseMarkdownLines when
        // tableMode === "sentinel". Carries the raw header + rows so the
        // portal renders a real HTML table with markdown cell content (so
        // [label](url) inside cells stays clickable, instead of being flattened
        // into plain text by the box-art width-fitter).
        if (currentLine?.kind === "markdownTable") {
            blocks.push({
                type: "table",
                headerRows: Array.isArray(currentLine.header) && currentLine.header.length > 0
                    ? [currentLine.header]
                    : [],
                bodyRows: Array.isArray(currentLine.rows) ? currentLine.rows : [],
            });
            index += 1;
            continue;
        }

        const currentText = lineText(currentLine);

        if (isBoxTopLine(currentText) && currentText.includes("┬")) {
            const headerRows = [];
            const bodyRows = [];
            let currentRowGroup = [];
            let inHeader = true;
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    if (currentRowGroup.length > 0) {
                        const mergedRow = mergeBoxTableRowGroup(currentRowGroup);
                        if (mergedRow.length > 0) {
                            if (inHeader) headerRows.push(mergedRow);
                            else bodyRows.push(mergedRow);
                        }
                    }
                    index += 1;
                    break;
                }
                if (isBoxDividerLine(nextText)) {
                    if (currentRowGroup.length > 0) {
                        const mergedRow = mergeBoxTableRowGroup(currentRowGroup);
                        if (mergedRow.length > 0) {
                            if (inHeader) headerRows.push(mergedRow);
                            else bodyRows.push(mergedRow);
                        }
                    }
                    currentRowGroup = [];
                    inHeader = false;
                    index += 1;
                    continue;
                }
                if (isBoxContentLine(nextText)) {
                    const cells = splitBoxTableCells(nextText);
                    if (cells.length > 0) {
                        currentRowGroup.push(cells);
                    }
                }
                index += 1;
            }

            blocks.push({ type: "table", headerRows, bodyRows });
            continue;
        }

        if (
            currentLine?.kind === "runs"
            && Array.isArray(currentLine.runs)
            && currentLine.runs.length === 1
            && isBoxTopLine(currentText)
        ) {
            const language = extractCodeFenceLanguage(currentLine);
            const codeLines = [];
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    index += 1;
                    break;
                }
                if (isBoxContentLine(nextText)) {
                    codeLines.push(extractCodeFenceLine(nextLine));
                } else {
                    codeLines.push(lineText(nextLine));
                }
                index += 1;
            }

            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }

            blocks.push({
                type: "code",
                language: language || "text",
                content: codeLines.join("\n"),
            });
            continue;
        }

        if (
            currentLine?.kind === "runs"
            && Array.isArray(currentLine.runs)
            && currentLine.runs.length > 2
            && isBoxTopLine(currentText)
        ) {
            const headerRuns = extractFramedRuns(currentLine);
            const borderColor = currentLine.runs[0]?.color || "gray";
            const bodyLines = [];
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    index += 1;
                    break;
                }
                if (isBoxContentLine(nextText)) {
                    bodyLines.push(extractFramedRuns(nextLine));
                } else {
                    bodyLines.push(nextLine?.kind === "runs"
                        ? nextLine.runs
                        : [{ text: lineText(nextLine), color: nextLine?.color || null }]);
                }
                index += 1;
            }

            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }

            blocks.push({ type: "card", headerRuns, bodyLines, borderColor });
            continue;
        }

        blocks.push({ type: "line", line: currentLine });
        index += 1;
    }

    return blocks;
}

function StructuredChatBlocks({ lines, theme, controller = null }) {
    // canvasUpdate-flagged lines are the host's affordance (an artifact link
    // for a host that cannot render the canvas). In the browser the canvas
    // pane updating IS the signal, so the chat skips them outright — desktop
    // and mobile share this renderer, so one filter covers both.
    //
    // canvasAction lines are NOT skipped: pressing a button in the drawn page
    // is a real thing the viewer did, and dropping it leaves an unexplained
    // gap before the agent's reply. Line renders it as one collapsed row.
    const blocks = React.useMemo(
        () => parseStructuredChatBlocks((lines || []).filter((line) => !line?.canvasUpdate)),
        [lines],
    );
    return React.createElement(StructuredBlockList, { blocks, theme, controller });
}

// Authenticated artifact thumbnails: bytes are fetched through the transport
// (Bearer token) and served to <img> as object URLs. Module-level cache so
// scrolling the transcript doesn't refetch; oldest entries are revoked at cap.
const ARTIFACT_THUMB_CACHE = new Map();
const ARTIFACT_THUMB_CACHE_MAX = 60;
// Each file's invalidation stamp (a value of one counter, never reused), and the mounted images to tell.
const ARTIFACT_THUMB_REVS = new Map();
const ARTIFACT_THUMB_REVS_MAX = 500;
let artifactThumbRevSeq = 0;
const ARTIFACT_THUMB_LISTENERS = new Set();

/**
 * A file's bytes changed, or it was deleted: drop its cached thumbnail and free its object URL, stamp it so a download
 * already under way is not kept, and tell the mounted images that show it (useArtifactThumbRevision) to read it again.
 */
function evictArtifactThumbCache(sessionId, filename) {
    const key = `${sessionId}/${filename}`;
    ARTIFACT_THUMB_REVS.delete(key);
    ARTIFACT_THUMB_REVS.set(key, ++artifactThumbRevSeq);
    while (ARTIFACT_THUMB_REVS.size > ARTIFACT_THUMB_REVS_MAX) ARTIFACT_THUMB_REVS.delete(ARTIFACT_THUMB_REVS.keys().next().value);
    const cached = ARTIFACT_THUMB_CACHE.get(key);
    if (cached) {
        ARTIFACT_THUMB_CACHE.delete(key);
        // A download still under way sees the new stamp and frees its own URL.
        const url = cached.settledUrl;
        if (typeof url === "string" && url.startsWith("blob:")) URL.revokeObjectURL(url);
    }
    for (const listener of [...ARTIFACT_THUMB_LISTENERS]) {
        try { listener(sessionId, filename); } catch { /* the listener's problem */ }
    }
}

/** A number that changes each time one of `filenames` in the session is invalidated: an effect dependency that reads it again. */
function useArtifactThumbRevision(sessionId, filenames) {
    const [rev, setRev] = React.useState(0);
    const key = (filenames || []).filter(Boolean).join("\u0000");
    React.useEffect(() => {
        if (!sessionId || !key) return undefined;
        const names = new Set(key.split("\u0000"));
        const listener = (sid, fname) => {
            if (sid === sessionId && names.has(fname)) setRev((value) => value + 1);
        };
        ARTIFACT_THUMB_LISTENERS.add(listener);
        return () => { ARTIFACT_THUMB_LISTENERS.delete(listener); };
    }, [sessionId, key]);
    return rev;
}

function fetchArtifactObjectUrl(controller, sessionId, filename) {
    const key = `${sessionId}/${filename}`;
    const cached = ARTIFACT_THUMB_CACHE.get(key);
    if (cached) {
        // Refresh LRU position.
        ARTIFACT_THUMB_CACHE.delete(key);
        ARTIFACT_THUMB_CACHE.set(key, cached);
        return cached;
    }
    const downloadResponse = controller?.transport?.api?.downloadArtifactResponse;
    if (typeof downloadResponse !== "function") {
        return Promise.reject(new Error("artifact download unavailable"));
    }
    const startRev = ARTIFACT_THUMB_REVS.get(key) || 0;
    // Bytes invalidated while they were downloading are never handed out or cached: free them and read again.
    const keepUnlessStale = (url) => {
        if ((ARTIFACT_THUMB_REVS.get(key) || 0) !== startRev) {
            if (url.startsWith("blob:")) URL.revokeObjectURL(url);
            if (ARTIFACT_THUMB_CACHE.get(key) === promise) ARTIFACT_THUMB_CACHE.delete(key);
            return fetchArtifactObjectUrl(controller, sessionId, filename);
        }
        promise.settledUrl = url;
        return url;
    };
    const promise = downloadResponse.call(controller.transport.api, sessionId, filename)
        .then(async (response) => {
            if (!response?.ok) throw new Error(`download failed (${response?.status})`);
            const blob = await response.blob();
            // Re-type from the extension when the stored content type is not an
            // image one. This is what made an agent-written bar_chart.svg
            // (uploaded as text/plain) render as a broken-image glyph: the blob
            // inherited text/plain and <img> will not paint that. Re-typing does
            // NOT widen the SVG-script exposure the block below guards against —
            // <img> never runs script in an SVG regardless of how it is typed,
            // and the click-through still goes to the artifact deep link.
            const imageMime = imageMimeFromFilename(filename);
            const typedBlob = imageMime && !IMAGE_CONTENT_TYPE_RE.test(blob.type)
                ? new Blob([blob], { type: imageMime })
                : blob;
            // An SVG never gets a same-origin blob: address: opened in a new
            // tab from it, its script would run as the portal. A data:
            // document has no origin.
            if (/^image\/svg\+xml\b/i.test(typedBlob.type)) {
                const bytes = new Uint8Array(await typedBlob.arrayBuffer());
                let text = "";
                for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
                return keepUnlessStale(`data:image/svg+xml;base64,${btoa(text)}`);
            }
            return keepUnlessStale(URL.createObjectURL(typedBlob));
        })
        .catch((error) => {
            // Failed fetches must not be cached — a retry on next render is fine.
            if (ARTIFACT_THUMB_CACHE.get(key) === promise) ARTIFACT_THUMB_CACHE.delete(key);
            throw error;
        });
    ARTIFACT_THUMB_CACHE.set(key, promise);
    while (ARTIFACT_THUMB_CACHE.size > ARTIFACT_THUMB_CACHE_MAX) {
        const [oldestKey, oldest] = ARTIFACT_THUMB_CACHE.entries().next().value;
        ARTIFACT_THUMB_CACHE.delete(oldestKey);
        // Free only the URL this entry made (settledUrl). An entry invalidated while it downloaded settles to a newer
        // entry's URL and never sets settledUrl: that URL belongs to the newer entry and stays live.
        Promise.resolve(oldest).then(() => {
            const url = oldest.settledUrl;
            oldest.settledUrl = null;
            if (typeof url === "string" && url.startsWith("blob:")) URL.revokeObjectURL(url);
        }).catch(() => {});
    }
    return promise;
}

function ArtifactImageStrip({ controller, sessionId, attachments }) {
    const [urls, setUrls] = React.useState({});
    // An attachment written again under its name shows the new image; a deleted one shows the error mark.
    const thumbRev = useArtifactThumbRevision(sessionId, React.useMemo(() => attachments.map((a) => a?.filename).filter(Boolean), [attachments]));
    React.useEffect(() => {
        if (!controller || !sessionId) return undefined;
        let cancelled = false;
        for (const attachment of attachments) {
            const filename = attachment?.filename;
            if (!filename) continue;
            fetchArtifactObjectUrl(controller, sessionId, filename)
                .then((url) => {
                    if (!cancelled) setUrls((prev) => (prev[filename] === url ? prev : { ...prev, [filename]: url }));
                })
                .catch(() => {
                    if (!cancelled) setUrls((prev) => (prev[filename] === "error" ? prev : { ...prev, [filename]: "error" }));
                });
        }
        return () => { cancelled = true; };
    }, [controller, sessionId, attachments, thumbRev]);

    return React.createElement("div", { className: "ps-chat-image-strip" },
        attachments.map((attachment, index) => {
            const filename = attachment?.filename || `image-${index}`;
            const url = urls[filename];
            if (url && url !== "error") {
                return React.createElement("img", {
                    key: `thumb:${index}:${filename}`,
                    className: "ps-chat-image-thumb",
                    src: url,
                    alt: filename,
                    title: `${filename} — click to view full size`,
                    onClick: () => { try { window.open(url, "_blank", "noopener"); } catch { /* popup blocked */ } },
                });
            }
            return React.createElement("div", {
                key: `thumb:${index}:${filename}`,
                className: `ps-chat-image-thumb is-pending${url === "error" ? " is-error" : ""}`,
                title: filename,
            }, url === "error" ? "⚠" : "🖼");
        }));
}

const PreviewMessageContent = React.memo(function PreviewMessageContent({ content, theme, controller }) {
    const lines = React.useMemo(
        () => normalizeLines(parseMarkdownLines(content, { width: 120, tableMode: "sentinel" })),
        [content],
    );
    return React.createElement(StructuredChatBlocks, { lines, theme, controller });
});

const AssistantPreviewCard = React.memo(function AssistantPreviewCard({ line, theme, controller }) {
    // Saved updates should be readable immediately. The viewport below keeps
    // long updates scrollable without taking over the whole chat pane.
    const [open, setOpen] = React.useState(line.text === "Agent update");
    const [revealed, setRevealed] = React.useState(
        !line.liveStartedAt || Date.now() - line.liveStartedAt >= 200,
    );
    const viewportRef = React.useRef(null);
    const contentRef = React.useRef(null);
    const followRef = React.useRef(true);
    const snapshotRef = React.useRef(null);
    const expanded = open || line.final;
    React.useLayoutEffect(() => {
        // A live preview can become a saved update in the same card.
        if (line.text === "Agent update") setOpen(true);
    }, [line.text]);
    // Keep already-mounted markdown/disclosures when closed, but don't parse
    // new hidden deltas. Reopening catches up in a single render.
    if (expanded) snapshotRef.current = line;
    const snapshot = snapshotRef.current;

    React.useEffect(() => {
        if (line.final || revealed) return undefined;
        const timer = setTimeout(() => setRevealed(true), Math.max(0, Math.min(200, 200 - (Date.now() - line.liveStartedAt))));
        return () => clearTimeout(timer);
    }, [line.final, line.liveStartedAt, revealed]);

    React.useLayoutEffect(() => {
        if (!expanded || line.final) return undefined;
        const follow = () => {
            const viewport = viewportRef.current;
            if (viewport && line.isLive && followRef.current) viewport.scrollTop = viewport.scrollHeight;
        };
        follow();
        // Images, tables and an opened reasoning disclosure may resize after
        // the delta render. Only the inner viewport follows their growth.
        const observer = new ResizeObserver(follow);
        if (contentRef.current) observer.observe(contentRef.current);
        return () => observer.disconnect();
    }, [expanded, line.final, line.isLive, snapshot]);

    // A fast durable answer can beat the preview reveal too. Never flash a
    // one-frame "Saved" card between its last delta and turn completion.
    if (!line.final && !revealed) return null;

    return React.createElement("details", {
        className: `ps-system-notice ps-assistant-preview${line.final ? " is-final" : ""}`,
        "data-scroll-key": line.previewKey ? `preview:${line.previewKey}` : undefined,
        open: expanded,
        onToggle: (event) => {
            if (event.target === event.currentTarget && !line.final) setOpen(event.currentTarget.open);
        },
    },
    React.createElement("summary", {
        className: "ps-system-notice-summary ps-canvas-action-summary",
        // The completed answer is ordinary transcript, not a collapsible
        // preview. Keep this same shell/body mounted through promotion.
        tabIndex: line.final ? -1 : undefined,
        onClick: (event) => { if (line.final) event.preventDefault(); },
    }, line.final
        ? React.createElement(Runs, { runs: line.headerRuns, theme })
        : React.createElement(React.Fragment, null,
            React.createElement("span", { className: "ps-canvas-action-tag" }, "Agent"),
            React.createElement("span", { className: "ps-system-notice-summary-text" }, line.text),
            line.statusText ? React.createElement("span", { className: "ps-preview-status" }, line.statusText) : null)),
    React.createElement("div", {
        ref: viewportRef,
        className: "ps-assistant-preview-viewport",
        tabIndex: expanded && !line.final ? 0 : undefined,
        role: line.final ? undefined : "region",
        "aria-label": line.final ? undefined : line.text,
        onScroll: (event) => {
            if (!line.final) {
                event.stopPropagation();
                followRef.current = getScrollDistanceToBottom(event.currentTarget) <= 24;
            }
        },
        onWheel: (event) => {
            if (!line.final) {
                if (event.deltaY < 0) followRef.current = false;
            }
        },
        onTouchStart: () => {
            if (!line.final) followRef.current = false;
        },
        onKeyDown: (event) => {
            if (!line.final && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
                event.stopPropagation();
                if (["ArrowUp", "PageUp", "Home"].includes(event.key)) followRef.current = false;
            }
        },
    }, React.createElement("div", { ref: contentRef, className: "ps-assistant-preview-content" },
        snapshot?.reasoningText ? React.createElement(SystemNoticeLine, {
            key: "reasoning",
            line: { text: line.isLive ? "Thinking" : "Thought", body: snapshot.reasoningText, streamReasoning: true },
            theme,
        }) : null,
        snapshot?.body ? React.createElement(PreviewMessageContent, {
            key: "message", content: snapshot.body, width: snapshot.width, theme, controller,
        }) : null,
        snapshot?.truncated && line.isLive
            ? React.createElement("div", { className: "ps-preview-status" }, "Preview paused — the full answer will appear when complete.")
            : null)));
});
/**
 * A Stop or Steer transcript item (session turn control). A steer reads as
 * a user message with a "steer" badge and its outcome; a Stop as a short
 * system line. The data-testid contract here is asserted by the UX pass:
 * control-steer / control-stop / control-stop-legacy with data-control-seq,
 * data-outcome and data-actor-kind (user, or agent for a parent agent's
 * control), and control-outcome-badge inside an item.
 */
const TurnControlItem = React.memo(function TurnControlItem({ control, theme }) {
    const outcome = control.outcome || "pending";
    const badge = React.createElement("span", {
        className: `ps-control-badge is-${outcome}`,
        "data-testid": "control-outcome-badge",
        "data-outcome": outcome,
        style: { color: resolveColor(theme, control.color) },
    }, control.label || outcome);
    const time = control.time ? React.createElement("span", { className: "ps-control-time" }, control.time) : null;
    if (control.controlKind === "stop-legacy") {
        return React.createElement("div", {
            className: "ps-control-item is-stop is-legacy",
            "data-testid": "control-stop-legacy",
            "data-outcome": outcome,
        }, time, React.createElement("span", { className: "ps-control-glyph", "aria-hidden": true }, "■"),
        React.createElement("span", null, control.text || "Turn stopped by user."),
        outcome === "stop_forced" ? React.createElement("span", { className: "ps-control-note" }, "(forced)") : null);
    }
    const seq = control.seq == null ? undefined : String(control.seq);
    if (control.controlKind === "stop") {
        return React.createElement("div", {
            className: "ps-control-item is-stop",
            "data-testid": "control-stop",
            "data-scroll-key": seq ? `control:stop:${seq}` : undefined,
            "data-control-seq": seq,
            "data-outcome": outcome,
            "data-actor-kind": control.actorKind,
        }, time, React.createElement("span", { className: "ps-control-glyph", "aria-hidden": true }, "■"),
        React.createElement("span", { className: "ps-control-title" }, control.speaker && control.speaker !== "You" ? `${control.speaker}: Stop` : "Stop"),
        badge,
        control.reason ? React.createElement("span", { className: "ps-control-note" }, control.reason) : null);
    }
    return React.createElement("div", {
        className: "ps-control-item is-steer",
        "data-testid": "control-steer",
        "data-scroll-key": seq ? `control:steer:${seq}` : undefined,
        "data-control-seq": seq,
        "data-outcome": outcome,
        "data-actor-kind": control.actorKind,
    },
    React.createElement("div", { className: "ps-control-header" },
        time,
        React.createElement("span", { className: "ps-control-speaker" }, control.speaker || "You"),
        React.createElement("span", { className: "ps-control-kind" }, "steer"),
        badge),
    React.createElement("div", { className: "ps-control-text" }, control.text || ""));
});

// Renders parsed chat blocks; sentinel card blocks recurse through this list
// so structured content (box/markdown tables, code fences) inside a card
// renders exactly the same as it does at top level.
const StructuredBlockList = React.memo(function StructuredBlockList({ blocks, theme, controller = null }) {
    return React.createElement(React.Fragment, null,
        (blocks || []).map((block, index) => {
            if (block.type === "nativeTasks") {
                return React.createElement(NativeTaskCard, { key: block.key || block.group.id, group: block.group,
                    colors: { starting: resolveColor(theme, "cyan"), running: resolveColor(theme, "cyan"),
                        waiting: resolveColor(theme, "yellow"), completed: resolveColor(theme, "green"),
                        failed: resolveColor(theme, "red"), cancelled: resolveColor(theme, "gray"), interrupted: resolveColor(theme, "yellow") } });
            }
            if (block.type === "chatCallGroup") {
                return React.createElement(ChatActivityRun, { key: block.key || block.groupKey, calls: block.calls });
            }
            if (block.type === "turnControl") {
                return React.createElement(TurnControlItem, {
                    key: block.key || `control:${block.control.controlKind}:${block.control.seq ?? index}`,
                    control: block.control,
                    theme,
                });
            }
            if (block.type === "group") {
                return React.createElement("div", {
                    key: block.key || `group:${index}`,
                    className: "ps-chat-group",
                    "data-testid": block.group || undefined,
                    "data-client-message-id": block.clientMessageIds.length > 0 ? block.clientMessageIds.join(" ") : undefined,
                }, React.createElement(StructuredBlockList, { blocks: block.blocks, theme, controller }));
            }
            if (block.type === "assistantPreview") {
                return React.createElement(AssistantPreviewCard, {
                    key: block.key || block.line.previewKey,
                    line: block.line,
                    theme,
                    controller,
                });
            }
            if (block.type === "imageAttachments") {
                return React.createElement(ArtifactImageStrip, {
                    key: block.key || `imageAttachments:${index}`,
                    controller,
                    sessionId: block.sessionId,
                    attachments: block.attachments,
                });
            }
            if (block.type === "preserve") {
                const variantClass = block.splashVariant ? ` is-splash-${block.splashVariant}` : "";
                const preserveKey = block.key || `preserve:${index}`;
                return React.createElement("div", { key: preserveKey, className: `ps-chat-preserve-block${variantClass}` },
                    block.lines.map((line, lineIndex) => React.createElement(Line, {
                        key: `${preserveKey}:${lineIndex}`,
                        line,
                        theme,
                        className: "ps-line-preserve",
                    })));
            }

            if (block.type === "code") {
                const chatIsDiff = isDiffLanguage(block.language);
                const codeKey = block.key || `code:${index}`;
                const chatCodeSection = React.createElement("section", {
                    key: codeKey,
                    className: `ps-md-code-block ps-chat-code-block${chatIsDiff ? " is-diff" : ""}`,
                },
                    React.createElement("div", { className: "ps-md-code-header" }, block.language || "text"),
                    React.createElement("pre", { className: "ps-md-code-pre" },
                        React.createElement("code", null, chatIsDiff
                            ? renderDiffCode(block.content || "", theme)
                            : renderHighlightedCode(block.content || "", block.language, theme))));
                if (isMermaidLanguage(block.language)) {
                    return React.createElement(MermaidDiagram, {
                        key: codeKey,
                        code: block.content || "",
                        theme,
                        fallback: chatCodeSection,
                    });
                }
                return chatCodeSection;
            }

            if (block.type === "card") {
                const cardKey = block.key || `card:${block.cardKey || index}`;
                return React.createElement("section", {
                    key: cardKey,
                    "data-scroll-key": block.cardKey ? `card:${block.cardKey}` : undefined,
                    className: "ps-chat-card",
                    style: { "--ps-chat-card-accent": resolveColor(theme, block.borderColor) || "var(--ps-border)" },
                },
                React.createElement("header", { className: "ps-chat-card-header" },
                    React.createElement(Runs, { runs: block.headerRuns, theme })),
                React.createElement("div", { className: "ps-chat-card-body" },
                    Array.isArray(block.blocks)
                        ? React.createElement(StructuredBlockList, { blocks: block.blocks, theme, controller })
                        : (block.bodyLines || []).map((bodyRuns, bodyIndex) => React.createElement("div", {
                            key: `${cardKey}:line:${bodyIndex}`,
                            className: "ps-chat-card-line",
                        }, React.createElement(Runs, { runs: bodyRuns, theme })) )));
            }

            if (block.type === "table") {
                const tableKey = block.key || `table:${index}`;
                const headerRows = block.headerRows || [];
                const bodyRows = block.bodyRows || [];
                const columnCount = Math.max(
                    1,
                    ...headerRows.map((row) => row.length),
                    ...bodyRows.map((row) => row.length),
                );
                const fitToWidth = columnCount <= 6;
                // Default: rely on the browser's auto-table-layout under
                // fit-content for short / uniform tables (best
                // proportional sizing). When one column has long prose
                // (Mechanism / Description / Notes), auto-layout squeezes
                // the rigid columns; computeFitWidthColumnLayout picks a
                // flex column and assigns explicit widths so the rigid
                // columns stay at content-fit and the flex column wraps to
                // absorb the remainder.
                const layout = fitToWidth
                    ? computeFitWidthColumnLayout([...headerRows, ...bodyRows])
                    : null;
                const hasFlexColumn = !!layout;
                const flexIndex = layout ? layout.flexIndex : -1;
                const cellClass = (cellIndex) => (cellIndex === flexIndex ? "is-flex-column" : null);
                const columnLabels = buildTableColumnLabels(headerRows, columnCount);
                const tableClass = `ps-chat-table${fitToWidth ? " is-fit-width" : ""}${hasFlexColumn ? " has-flex-column" : ""}`;
                const wrapClass = `ps-chat-table-wrap${fitToWidth ? " is-fit-width" : ""}${hasFlexColumn ? " has-flex-column" : ""}`;
                return React.createElement("div", {
                    key: tableKey,
                    className: wrapClass,
                },
                    React.createElement("table", {
                        className: tableClass,
                        style: layout?.minWidth ? { "--ps-table-min-width": layout.minWidth } : undefined,
                    },
                        layout
                            ? React.createElement("colgroup", null,
                                layout.widths.map((width, columnIndex) => React.createElement("col", {
                                    key: `col:${columnIndex}`,
                                    className: cellClass(columnIndex) || undefined,
                                    style: { width },
                                })))
                            : null,
                        headerRows.length > 0
                            ? React.createElement("thead", null,
                                headerRows.map((row, rowIndex) => React.createElement("tr", { key: `thead:${rowIndex}` },
                                    Array.from({ length: columnCount }, (_, cellIndex) => React.createElement("th", {
                                        key: `th:${rowIndex}:${cellIndex}`,
                                        className: cellClass(cellIndex) || undefined,
                                    },
                                        renderInlineMarkdown(row[cellIndex] || "", theme, `${tableKey}:head:${rowIndex}:${cellIndex}`))))))
                            : null,
                        React.createElement("tbody", null,
                            bodyRows.map((row, rowIndex) => React.createElement("tr", { key: `tbody:${rowIndex}` },
                                Array.from({ length: columnCount }, (_, cellIndex) => React.createElement("td", {
                                    key: `td:${rowIndex}:${cellIndex}`,
                                    className: cellClass(cellIndex) || undefined,
                                    "data-label": columnLabels[cellIndex] || undefined,
                                },
                                    React.createElement("span", { className: "ps-table-cell-value" },
                                        renderInlineMarkdown(row[cellIndex] || "", theme, `${tableKey}:${rowIndex}:${cellIndex}`)))))))));
            }

            return React.createElement(Line, { key: block.key || `line:${index}`, line: block.line, theme });
        }));
});

function Panel({ title, titleRight = null, color = "gray", focused = false, actions = null, children, theme, className = "" }) {
    const accent = resolveColor(theme, color);
    // A panel with nothing to put in its header should not render one. Nested
    // panels (the artifact list and preview inside Files) were spending a full
    // header row restating what the enclosing pane already said.
    const hasHeader = Boolean(
        (Array.isArray(title) ? title.length > 0 : String(title ?? "").trim())
        || titleRight
        || actions,
    );
    return React.createElement("section", {
        className: `ps-panel${focused ? " is-focused" : ""}${hasHeader ? "" : " is-chromeless"}${className ? ` ${className}` : ""}`,
        style: { "--ps-panel-accent": accent || "var(--ps-border)" },
    },
    hasHeader ? React.createElement("header", { className: "ps-panel-header" },
        // OF-S2-5-F1: a title with the "Has Workflows" mark keeps the mark on screen right after the title text.
        React.createElement("div", { className: `ps-panel-title${splitOwnerMark(title) ? " has-owner-mark" : ""}` },
            Array.isArray(title)
                ? splitOwnerMark(title)
                    ? React.createElement(TitleTextWithOwnerMark, { runs: title, theme, textClassName: "ps-panel-title__text", restClassName: "ps-panel-title__rest" })
                    : React.createElement(Runs, { runs: title, theme })
                : flattenTitleText(title)),
        titleRight || actions
            ? React.createElement("div", { className: "ps-panel-header-right" },
                titleRight
                    ? React.createElement("div", { className: "ps-panel-title-right" },
                        React.isValidElement(titleRight)
                            ? titleRight
                            : Array.isArray(titleRight)
                                ? React.createElement(Runs, { runs: titleRight, theme })
                                : flattenTitleText(titleRight))
                    : null,
                actions ? React.createElement("div", { className: "ps-panel-actions" }, actions) : null,
            )
            : null,
    ) : null,
    React.createElement("div", { className: "ps-panel-body" }, children));
}

/**
 * Node Map body: the shared lines, with node rows made clickable. A run
 * carrying `nodeSelect` marks its whole line as a node row — clicking
 * selects (or toggle-clears) that node, which also scopes the Activity pane.
 */
function PortalNodeMapLines({ lines, theme, controller }) {
    return React.createElement("div", { className: "ps-nodemap" },
        (lines || []).map((line, index) => {
            // ScrollLinesPanel normalizes every line to {kind:"runs", runs}
            // before renderBody — unwrap that shape first, then tolerate the
            // raw array/object shapes for direct (test) rendering.
            const runs = Array.isArray(line?.runs) ? line.runs : Array.isArray(line) ? line : [line];
            const nodeSelect = runs.find((run) => run?.nodeSelect)?.nodeSelect || null;
            const nodeSelected = runs.some((run) => run?.nodeSelected);
            const content = React.createElement(Runs, { runs, theme });
            if (nodeSelect) {
                return React.createElement("button", {
                    key: `line:${index}`,
                    type: "button",
                    className: `ps-nodemap__row${nodeSelected ? " is-selected" : ""}`,
                    // pointerdown, not click: the pane claims focus on
                    // mousedown, and any resulting re-render must not be able
                    // to eat the click before mouseup lands.
                    onPointerDown: (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        controller.selectNodeMapNode(nodeSelect);
                    },
                }, content);
            }
            return React.createElement("div", { key: `line:${index}`, className: "ps-nodemap__line" }, content);
        }));
}

function PortalSequenceLines({ lines, theme, completionByTurn }) {
    const [expanded, setExpanded] = React.useState(() => new Set());
    const toggle = React.useCallback((key) => {
        setExpanded((current) => {
            const next = new Set(current);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);
    const compactNumber = (value) => Number(value || 0).toLocaleString("en-US");
    const formatTokenK = (value) => {
        const tokens = Number(value || 0);
        if (!Number.isFinite(tokens)) return "?K";
        const scaled = tokens / 1000;
        const decimals = Math.abs(scaled) >= 10 ? 1 : 2;
        return `${scaled.toFixed(decimals)}K`;
    };
    const formatDurationSeconds = (value) => {
        const ms = Number(value || 0);
        if (!Number.isFinite(ms)) return "?s";
        return `${(ms / 1000).toFixed(1)}s`;
    };
    const shortModelOnly = (value) => {
        const model = String(value || "").trim();
        if (!model) return "unknown";
        const parts = model.split(":").filter(Boolean);
        const last = parts[parts.length - 1] || "";
        const modelIndex = parts.length > 1 && REASONING_EFFORT_LABELS.has(last.toLowerCase())
            ? parts.length - 2
            : parts.length - 1;
        const maybeModel = parts[Math.max(0, modelIndex)] || parts[0];
        return maybeModel || "unknown";
    };

    return React.createElement(React.Fragment, null,
        lines.map((line, index) => {
            // The selector tags the completed-turn run structurally; the display
            // text is width-truncated in narrow columns, so never regex it.
            const completedTurn = line?.kind === "runs" && Array.isArray(line.runs)
                ? line.runs.find((run) => run?.completedTurn != null)?.completedTurn
                : null;
            const completion = completedTurn != null ? completionByTurn.get(Number(completedTurn)) : null;
            if (!completion) {
                return React.createElement(Line, { key: `line:${index}`, line, theme });
            }
            const data = completion.data || {};
            const key = String(completion.seq ?? `${data.turnIndex ?? completedTurn}:${completion.createdAt ?? index}`);
            const isExpanded = expanded.has(key);
            const fullModelLabel = data.reasoningEffort ? `${data.model || "(unknown)"}:${data.reasoningEffort}` : (data.model || "(unknown)");
            const modelLabel = shortModelOnly(data.model);
            const duration = data.durationMs != null ? formatDurationSeconds(data.durationMs) : "duration n/a";
            const durationDetail = data.durationMs != null ? `${compactNumber(data.durationMs)} ms` : "duration n/a";
            const tokens = `${formatTokenK(data.tokensInput)} / ${formatTokenK(data.tokensOutput)}`;
            const details = [
                ["model", fullModelLabel],
                ["started", data.startedAt ? new Date(data.startedAt).toLocaleString() : null],
                ["ended", data.endedAt ? new Date(data.endedAt).toLocaleString() : null],
                ["duration", durationDetail],
                ["tokens", `${compactNumber(data.tokensInput)} in / ${compactNumber(data.tokensOutput)} out`],
                ["cache", `${compactNumber(data.tokensCacheRead)} read / ${compactNumber(data.tokensCacheWrite)} write`],
                ["tools", `${compactNumber(data.toolCalls)} calls / ${compactNumber(data.toolErrors)} errors`],
                ["names", Array.isArray(data.toolNames) && data.toolNames.length ? data.toolNames.join(", ") : null],
                ["worker", data.workerNodeId || null],
                ["result", data.resultType || null],
                ["error", data.errorMessage || null],
            ].filter(([, value]) => value != null && value !== "");
            return React.createElement(React.Fragment, { key: `seq:${index}` },
                React.createElement(Line, { line, theme }),
                React.createElement("button", {
                    type: "button",
                    className: "ps-sequence-turn-divider",
                    onClick: () => toggle(key),
                },
                    React.createElement("span", { className: "ps-sequence-turn-caret" }, isExpanded ? "v" : ">"),
                    React.createElement("span", { className: "ps-sequence-turn-rule" }, "--- "),
                    React.createElement("span", { className: "ps-sequence-turn-key" }, "Mod: "),
                    React.createElement("span", { className: "ps-sequence-turn-model" }, modelLabel),
                    React.createElement("span", { className: "ps-sequence-turn-rule" }, " ("),
                    React.createElement("span", { className: "ps-sequence-turn-key" }, "tok: "),
                    React.createElement("span", { className: "ps-sequence-turn-tokens" }, tokens),
                    React.createElement("span", { className: "ps-sequence-turn-rule" }, ", "),
                    React.createElement("span", { className: "ps-sequence-turn-key" }, "dur: "),
                    React.createElement("span", { className: "ps-sequence-turn-duration" }, duration),
                    React.createElement("span", { className: "ps-sequence-turn-rule" }, ") ---"),
                ),
                isExpanded
                    ? React.createElement("div", { className: "ps-sequence-turn-details" },
                        details.map(([label, value]) => React.createElement("div", { key: label },
                            React.createElement("span", { className: "ps-sequence-turn-detail-label" }, `${label}: `),
                            React.createElement("span", null, String(value)),
                        )))
                    : null,
            );
        }),
    );
}


/**
 * Which focus region owns a scrollable pane.
 *
 * Keyboard scrolling already routes through focusRegion
 * (controller.getScrollablePaneForFocus), but nothing set the focus when you
 * CLICKED a pane — so the scroll keys kept acting on whatever was focused
 * last. Clicking into a scrollable pane now claims the keys for it.
 */
const PANE_KEY_FOCUS_REGIONS = {
    chat: "chat",
    activity: "activity",
    inspector: "inspector",
    // The preview is reached through the inspector's Files tab, and the
    // controller maps inspector-focus + files-tab back to filePreview.
    filePreview: "inspector",
};

function focusRegionForPaneKey(paneKey, override = null) {
    // The DETACHED preview sits in the activity slot, so clicking it must claim
    // activity focus — that is what distinguishes "clicked the preview" from
    // "clicked the artifact list", which keeps inspector focus and drives the
    // selection with the same keys.
    if (override) return override;
    return PANE_KEY_FOCUS_REGIONS[String(paneKey || "")] || null;
}

function ScrollLinesPanel({ title, titleRight = null, color, focused, actions, lines, blocks = null, scrollTail = null, scrollTailKey = "", stickyLines = [], bottomStickyTop = null, bottomStickyLines = [], bottomStickyFooter = null, reserveBottomSticky = false, scrollOffset = 0, scrollMode = "top", paneKey, controller, className = "", panelClassName = "", topContent = null, bottomContent = null, structuredBlocks = false, stickyBottom = false, historyPullEnabled = false, historySessionId = null, renderBody = null, focusRegion = null, panelRef = null, ariaLive = null, dataSessionId = null }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const ref = React.useRef(null);
    // Mirror the scroll-panel node into the caller's ref too (panes measure
    // their own content width from it — see useMeasuredPaneColumns).
    const setPanelNode = React.useCallback((node) => {
        ref.current = node;
        if (typeof panelRef === "function") panelRef(node);
        else if (panelRef) panelRef.current = node;
    }, [panelRef]);
    const stickyRef = React.useRef(null);
    const syncingHorizontalRef = React.useRef(false);
    const hasPrebuiltBlocks = Array.isArray(blocks);
    const { normalizedLines, onScroll, onTouchStart, onTouchEnd, onTouchCancel, topPullDistance, loadingOlderHistory } = useScrollSync(
        ref,
        hasPrebuiltBlocks ? blocks : lines,
        scrollOffset,
        scrollMode,
        paneKey,
        controller,
        { stickyBottom, historyPullEnabled, historySessionId, tailRevision: scrollTailKey, preNormalized: hasPrebuiltBlocks },
    );
    const normalizedSticky = React.useMemo(() => normalizeLines(stickyLines), [stickyLines]);
    const normalizedBottomSticky = React.useMemo(() => normalizeLines(bottomStickyLines), [bottomStickyLines]);
    const preserveHorizontalScroll = className.includes("is-preserve") && panelClassName.includes("has-preserved-sticky");

    // A stale sideways offset is how a fitted grid greets the reader with its
    // timestamps and header sliced off: pan once, switch tabs or sessions, and
    // the new content inherits the old scrollLeft. Reset it whenever the pane's
    // identity changes — the user's own pan within a view still stands.
    const horizontalResetKey = `${paneKey}:${title}`;
    React.useEffect(() => {
        // Two passes, deliberately: the first runs before the new view's lines
        // have laid out, and the sticky-header scroll sync can copy a stale
        // offset back onto the body afterwards. The rAF pass lands after both
        // and is what actually sticks (observed on Stats, whose header row
        // syncs horizontally with the body).
        const reset = () => {
            if (ref.current) ref.current.scrollLeft = 0;
            if (stickyRef.current) stickyRef.current.scrollLeft = 0;
        };
        reset();
        const frame = typeof requestAnimationFrame === "function"
            ? requestAnimationFrame(() => { reset(); })
            : null;
        return () => { if (frame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); };
    }, [horizontalResetKey]);

    // Clicking (or touching) a scrollable pane makes the keyboard scroll keys
    // act on THAT pane. Fires on mousedown rather than click so a drag-select
    // inside the pane claims focus too.
    // Mouse only. On touch this fired on every tap, and setFocus runs the
    // region through normalizeFocusRegion, which rewrites a region missing
    // from the current layout to order[0] — so tapping the chat on a phone
    // was silently reassigning focus to the inspector and jumping to the
    // artifact list. Keyboard scroll targeting is meaningless on touch anyway.
    const claimFocus = React.useCallback(() => {
        const region = focusRegionForPaneKey(paneKey, focusRegion);
        if (region && controller?.setFocus) controller.setFocus(region);
    }, [controller, paneKey, focusRegion]);

    const syncScrollLeft = React.useCallback((source, target) => {
        if (!source || !target) return;
        if (Math.abs((target.scrollLeft || 0) - (source.scrollLeft || 0)) <= 1) return;
        syncingHorizontalRef.current = true;
        target.scrollLeft = source.scrollLeft;
        window.requestAnimationFrame(() => {
            syncingHorizontalRef.current = false;
        });
    }, []);

    // Edge fades follow real overflow: fade the TOP only when content is
    // clipped above (scrolled down) and the BOTTOM only when clipped below
    // (scrolled up). With content that fits, neither fades — the first and
    // last lines stay crisp.
    const [scrollShadow, setScrollShadow] = React.useState({ up: false, down: false });
    const updateScrollShadow = React.useCallback((el) => {
        if (!el) return;
        const up = el.scrollHeight - el.scrollTop - el.clientHeight > 4;
        const down = el.scrollTop > 4;
        setScrollShadow((cur) => (cur.up === up && cur.down === down ? cur : { up, down }));
    }, []);
    const handleBodyScroll = React.useCallback((event) => {
        onScroll();
        updateScrollShadow(event.currentTarget);
        if (!preserveHorizontalScroll || syncingHorizontalRef.current) return;
        syncScrollLeft(event.currentTarget, stickyRef.current);
    }, [onScroll, preserveHorizontalScroll, syncScrollLeft, updateScrollShadow]);
    // Re-read the shadow state when the CONTENT changes, not on every render:
    // reading scrollHeight is a forced layout, and with no dependency list
    // this ran on each keystroke's re-render of the pane.
    React.useEffect(() => {
        updateScrollShadow(ref.current);
    }, [updateScrollShadow, normalizedLines, normalizedBottomSticky, normalizedSticky]);
    // A column drag or a window resize changes clientHeight with no new
    // content; the shadow has to follow that too.
    React.useEffect(() => {
        const node = ref.current;
        if (!node || typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(() => updateScrollShadow(node));
        observer.observe(node);
        return () => observer.disconnect();
    }, [updateScrollShadow, ref]);

    const handleStickyScroll = React.useCallback((event) => {
        if (!preserveHorizontalScroll || syncingHorizontalRef.current) return;
        syncScrollLeft(event.currentTarget, ref.current);
    }, [preserveHorizontalScroll, syncScrollLeft]);

    return React.createElement(Panel, { title, titleRight, color, focused, actions, theme, className: panelClassName },
        typeof topContent === "function" ? topContent({ topPullDistance, loadingOlderHistory }) : topContent,
        normalizedSticky.length > 0
            ? React.createElement("div", {
                ref: stickyRef,
                className: `ps-panel-sticky${preserveHorizontalScroll ? " is-scroll-sync" : ""}`,
                onScroll: handleStickyScroll,
            },
                normalizedSticky.map((line, index) => React.createElement(Line, { key: `sticky:${index}`, line, theme })),
            )
            : null,
        React.createElement("div", { ref: setPanelNode, className: `ps-scroll-panel ${className}${scrollShadow.down ? " is-scrolled-down" : ""}${scrollShadow.up ? " is-scrolled-up" : ""}`.trim(), "data-session-scroll": focusRegion === "sessions" ? "1" : undefined, "data-session-id": dataSessionId || undefined, "aria-live": ariaLive || undefined, "aria-atomic": ariaLive ? "false" : undefined, onScroll: handleBodyScroll, onMouseDown: claimFocus, onTouchStart, onTouchEnd, onTouchCancel },
            typeof renderBody === "function"
                ? renderBody(normalizedLines, theme)
                : hasPrebuiltBlocks
                ? React.createElement(StructuredBlockList, { blocks, theme, controller })
                : structuredBlocks
                ? React.createElement(StructuredChatBlocks, { lines: normalizedLines, theme, controller })
                : normalizedLines.map((line, index) => React.createElement(Line, { key: `line:${index}`, line, theme })),
            scrollTail,
        ),
        (bottomStickyTop || bottomStickyFooter || normalizedBottomSticky.length > 0 || reserveBottomSticky)
            ? React.createElement("div", {
                className: `ps-panel-bottom-sticky${reserveBottomSticky ? " is-reserved" : ""}`,
            },
                bottomStickyTop,
                bottomStickyFooter,
                normalizedBottomSticky.map((line, index) => React.createElement(Line, { key: `bottom-sticky:${index}`, line, theme })),
            )
            : null,
        bottomContent);
}

// Rich (desktop-style) session row: a status dot instead of a glyph, the
// title in proportional type, and the id/age/model metadata demoted to a
// muted second line under the selected row. Depth becomes real indentation
// with a guide rail rather than an ASCII "└" prefix.

/**
 * Selected-session details, pinned to the bottom of the Sessions panel.
 *
 * This exists so the ROWS can stay one clean line each. Everything that used
 * to unfold under the selected row (and, in the rich list, under every row)
 * lives here instead, at a fixed spot the eye can return to — so switching
 * sessions no longer reflows the list.
 *
 * Web-only by construction: the host renders `row.detailRuns` itself and is
 * untouched by this.
 */
const SESSION_DETAIL_NONE = "—";

/**
 * The wait sentence the detail box should show, given the status it is ALREADY
 * showing. Pure, and exported so the agreement can be tested directly.
 *
 * `waitReason` is applied raw, but the status beside it is debounced — a change
 * is held for 5s by mergeSessionRowVisualStatus because the 4s catalog poll
 * (the CMS row) and the post-event detail sync (live orchestration) disagree
 * mid-turn. Reading one through the hold and the other around it made the
 * WAITING block blink in and out on every poll, and let the box read
 * "(running)" with a WAITING row underneath it at the same time.
 *
 * So the sentence is shown only while the status on screen agrees there is
 * something to wait for. A budget pause is not routed through here: it is
 * authoritative on its own and always shows.
 */
export function visibleWaitReason(session, statusLabel) {
    const reason = typeof session?.waitReason === "string" && session.waitReason.trim()
        ? clampWaitReason(session.waitReason)
        : null;
    if (!reason) return null;
    const status = String(statusLabel || "");
    // "waiting", and "waiting on 7" / "waiting on children" for a parent whose
    // descendants are still going.
    const waiting = status === "waiting"
        || status.startsWith("waiting on")
        || status === "input_required";
    return waiting ? reason : null;
}

/** Words kept before the sentence is clipped. A glance, not a document. */
export const WAIT_REASON_MAX_WORDS = 10;

/**
 * A ceiling on the clipped line, because a word count is not a length.
 *
 * These instructions carry session UUIDs and artifact filenames, and one of
 * those is a single 40-character "word" — ten of them ran to 100 characters
 * and wrapped the box anyway. Whichever limit is reached first wins.
 */
export const WAIT_REASON_MAX_CHARS = 72;

/**
 * One line's worth of a wait reason.
 *
 * `waitReason` is not one kind of text. `wait` asks the model for "why you're
 * waiting" and gets a sentence. `cron` asks for "what to do on each wake-up"
 * and gets an INSTRUCTION — the real wake-up prompt, which is replayed on
 * every fire and is routinely several paragraphs. Both land in the same column
 * and both used to be printed in full, so a cron session's detail box was its
 * entire next-turn plan under a one-word label.
 *
 * The stored value is left alone — for a cron it is load-bearing state, not
 * decoration. Only the display is cut, and newlines are flattened first so a
 * multi-paragraph prompt cannot smuggle its shape through the word count.
 */
export function clampWaitReason(
    text,
    maxWords = WAIT_REASON_MAX_WORDS,
    maxChars = WAIT_REASON_MAX_CHARS,
) {
    const flat = String(text ?? "").replace(/\s+/gu, " ").trim();
    if (!flat) return "";
    const words = flat.split(" ");
    let kept = words.slice(0, maxWords).join(" ");
    // Then the length ceiling, cutting back to a word boundary so the line
    // does not end mid-UUID. A first word that is already over the limit is
    // cut where it stands — better a clipped token than a wrapped box.
    if (kept.length > maxChars) {
        const cut = kept.slice(0, maxChars);
        const boundary = cut.lastIndexOf(" ");
        kept = boundary > 0 ? cut.slice(0, boundary) : cut;
    }
    if (kept === flat) return flat;
    // Trailing punctuation on the last kept word reads as a full stop followed
    // by an ellipsis ("plan,…"), so it goes.
    return `${kept.replace(/[.,;:—-]+$/u, "")}…`;
}

/**
 * What the detail box calls the sentence beside it.
 *
 * A cron session is not waiting *because of* this text — it is waiting for the
 * next tick, and the text is what it will then do. Naming it "Waiting" made
 * the wake-up instruction read as a stall reason.
 */
export function waitReasonLabel(session) {
    return session?.cronActive === true ? "On wake" : "Waiting";
}

/** A store that never changes, for a detail box drawn without a controller. */
const NO_DETAIL_CONTROLLER = Object.freeze({ getState: () => ({}), subscribe: () => () => {} });

function SessionDetailBox({ session, childCount = 0, pause = null, controller = null, collapsed = false, onToggle = null, onOpenBudget = null }) {
    // EVERY field renders on EVERY selection, empty ones as an em dash. The box
    // is a fixed grid of rows, so moving through the list cannot change its
    // height — a box that grew and shrank would shove the list under the
    // cursor mid-scroll. That is also why each value is a single clamped line.
    const field = (label, value, extraClass = "") => {
        const text = (value == null || value === "") ? SESSION_DETAIL_NONE : String(value);
        const empty = text === SESSION_DETAIL_NONE;
        return React.createElement("div", {
            className: `ps-session-detail-field${extraClass ? ` ${extraClass}` : ""}${empty ? " is-none" : ""}`,
            key: label,
        },
            React.createElement("span", { className: "ps-session-detail-label" }, label),
            React.createElement("span", { className: "ps-session-detail-value", title: text }, text));
    };
    // A row whose value is another session: its title, a link that selects it (one clamped line, like the others).
    const sessionField = (label, target) => {
        if (!target?.sessionId) return field(label, null);
        const text = target.title || `session ${String(target.sessionId).slice(0, 8)}`;
        return React.createElement("div", { className: "ps-session-detail-field", key: label },
            React.createElement("span", { className: "ps-session-detail-label" }, label),
            React.createElement("button", {
                type: "button", className: "ps-session-detail-value ps-session-detail-link", title: `Open ${text}`,
                onClick: () => { controller?.loadSession?.(target.sessionId)?.catch?.(() => {}); },
            }, text));
    };

    // Batch 8 (d-1): a workflow session has no model, context, cron or agent of its own. Its rows say what it runs, from
    // what the portal already holds (the session rows, and the workflow's view once its screen has read it: no fetch is
    // made for this box). An agent session that runs one of its steps says which workflow, instead of its cron.
    const store = controller || NO_DETAIL_CONTROLLER;
    const workflowViews = useControllerSelector(store, state => state?.ui?.workflowViews ?? null);
    const sessionsById = useControllerSelector(store, state => state?.sessions?.byId ?? null);
    const viewerKey = useControllerSelector(store, state => ownerKeyForOwner(state?.auth?.principal));
    const isWorkflow = session?.sessionKind === "workflow" && !session?.isGroup;
    const lookup = { ui: { workflowViews }, sessions: { byId: sessionsById } };
    const workflow = isWorkflow ? workflowSessionDetails(lookup, session) : null;
    const stepOf = isWorkflow ? null : workflowStepParent(lookup, session);
    // Started by a person (no parent agent): "You" for the viewer's own workflow, else its owner.
    const startedBy = !workflow ? null : workflow.startedBy
        ? sessionField("Started by", workflow.startedBy)
        : field("Started by", viewerKey && viewerKey === ownerKeyForOwner(session?.owner) ? "You"
            : session?.owner ? formatAdminPrincipalLabel(session.owner) : null);

    const usage = session?.contextUsage;
    const hasUsage = usage && Number.isFinite(usage.currentTokens) && Number.isFinite(usage.tokenLimit) && usage.tokenLimit > 0;
    const percent = hasUsage ? Math.round((usage.currentTokens / usage.tokenLimit) * 100) : null;
    const context = hasUsage
        ? `${formatCompactNumber(usage.currentTokens)} / ${formatCompactNumber(usage.tokenLimit)} · ${percent}%`
        : null;

    // "Cron vs not" is a question the list could only answer with a glyph, so
    // spell it out — an unscheduled session says "off" rather than going blank,
    // which would be indistinguishable from "unknown".
    let cron = null;
    if (session && !session.isGroup) {
        cron = "off";
        if (session.cronActive === true) {
            cron = session.cronKind === "wall-clock"
                ? `next ${formatCronTimestampForClient(session.cronNextFireAt)}`
                : typeof session.cronInterval === "number"
                    ? `every ${formatHumanDurationSeconds(session.cronInterval)}`
                    : "on";
        }
    }

    const model = session?.model
        ? (session.reasoningEffort && !String(session.model).includes(String(session.reasoningEffort))
            ? `${session.model}:${session.reasoningEffort}`
            : session.model)
        : null;

    const access = !session ? null
        : session.visibility === "shared_write" ? "shared · write"
            : session.visibility === "shared_read" ? "shared · read"
                : "private";
    // A session whose identity's policy refuses sharing says so beside its access, in the server's words (visible text,
    // clamped to the row; the full reason is the element's text and accessible name). Groups have no identity.
    const sharingState = session && !session.isGroup ? sessionSharingState(session) : null;
    const accessField = () => (sharingState?.state === "disabled"
        ? React.createElement("div", { className: "ps-session-detail-field is-sharing-off", key: "Access" },
            React.createElement("span", { className: "ps-session-detail-label" }, "Access"),
            React.createElement("span", { className: "ps-session-detail-value", title: `${access} · ${sharingState.reason}` },
                access, " · ",
                React.createElement("span", { className: "ps-sharing-off-mark", role: "note", title: sharingState.reason }, sharingState.reason)))
        : field("Access", access));

    // Groups have members rather than descendants; both answer "how many are
    // under this row", so they share the field.
    const children = session?.isGroup
        ? (session.memberCount == null ? null : String(session.memberCount))
        : (childCount > 0 ? String(childCount) : null);

    const statusSummary = selectSessionStatusSummary(session);

    // Why this session is stopped, where the person is standing.
    //
    // "(waiting)" is a state, not a reason, and the four reasons have four
    // different remedies — so the sentence is the server's own, the same one
    // the "Paused now" band shows, with a way through to the provider that
    // caused it. `waitReason` covers every OTHER kind of wait (a scheduled
    // one, an agent asking to sleep), which is a different fact and says so.
    //
    // The block is gated on the DEBOUNCED status, not on waitReason alone.
    // Without that gate the two halves of this box run on different clocks:
    // the Updated row holds a status change for 5s (mergeSessionRowVisualStatus)
    // while waitReason is applied raw, and mid-turn the two writers disagree —
    // the CMS row still carries the sentence after the live orchestration has
    // moved on, or the reverse. The result was a WAITING block blinking in and
    // out on every 4s poll, and a box that could read "(running)" with a
    // WAITING row under it at the same time.
    //
    // A budget pause is separate: it is authoritative on its own and is not
    // derived from the session's status, so it always shows.
    const waitReason = visibleWaitReason(session, statusSummary?.status);
    const pauseBlock = (!pause && !waitReason) ? null : React.createElement("div", {
        className: `ps-session-detail-pause${pause ? " is-paused" : ""}`,
    },
    React.createElement("span", { className: "ps-session-detail-label" },
        pause ? "Paused" : waitReasonLabel(session)),
    React.createElement("span", {
        className: "ps-session-detail-why",
        // Clipped on screen, whole on hover: for a cron the full text is the
        // wake-up instruction, and someone reading the box is often trying to
        // find out exactly what the next tick will do.
        ...(!pause && typeof session?.waitReason === "string" && session.waitReason.trim()
            ? { title: session.waitReason.trim() }
            : {}),
    },
        // The sentence already says when it clears wherever it can; `clears`
        // only fills the gap where it cannot.
        pause ? pause.reason : waitReason,
        pause && pause.clears
            ? React.createElement("span", { className: "ps-session-detail-clears" }, pause.clears)
            : null,
        pause && (controller || onOpenBudget) ? React.createElement("button", {
            type: "button", className: "ps-budget-link",
            title: pause.provider
                ? `Open ${pause.provider} in Providers & Budgets`
                : "Open providers and budgets",
            onClick: () => (onOpenBudget || (options => controller.openBudget(options)))(
                pause.provider ? { provider: pause.provider } : {},
            ).catch(() => {}),
        }, pause.provider ? `Open ${pause.provider}` : "Open providers and budgets") : null));

    const fullState = controller?.getState?.();
    const sandboxDetail = selectSessionToolsSandbox(
        fullState || { sessions: { byId: session?.sessionId ? { [session.sessionId]: session } : {} } },
        session?.sessionId,
    );
    // Collapsed, the box is one line: the state you check constantly (how full
    // the context is, when it last moved, whether it is stuck) without the ten
    // rows you look up once. Expanding is a click, and the choice is a
    // preference so it survives switching sessions and reloading. A workflow
    // shows its run instead of a context percentage.
    if (collapsed) {
        const marks = [];
        if (workflow) {
            if (workflow.run) marks.push(React.createElement("span", { key: "run", className: "ps-session-detail-mark" }, workflow.run));
        } else if (context) {
            marks.push(React.createElement("span", {
                key: "context",
                className: `ps-session-detail-mark${percent != null && percent >= 85 ? " is-hot" : percent != null && percent >= 70 ? " is-warm" : ""}`,
            }, percent != null ? `${percent}%` : context));
        }
        if (statusSummary) {
            marks.push(React.createElement("span", { key: "updated", className: "ps-session-detail-mark" },
                `${statusSummary.relative} (${statusSummary.status})`));
        }
        // A stopped session is the one thing you must not have to expand to
        // find out, so it keeps a marker in the collapsed line.
        if (pause || waitReason) {
            marks.push(React.createElement("span", {
                key: "halt",
                className: `ps-session-detail-mark${pause ? " is-paused" : ""}`,
                title: pause ? pause.reason : waitReason,
            }, pause ? "paused" : "waiting"));
        }
        return React.createElement("div", { className: "ps-session-detail-box is-collapsed" },
            React.createElement("button", {
                type: "button",
                className: "ps-session-detail-summary",
                "aria-expanded": false,
                title: "Show session details",
                onClick: onToggle,
            },
                React.createElement("span", { className: "ps-session-detail-twisty", "aria-hidden": "true" }, "▸"),
                React.createElement("span", { className: "ps-session-detail-summary-title" },
                    session?.title || SESSION_DETAIL_NONE),
                React.createElement("span", { className: "ps-session-detail-marks" }, marks)),
            // A stopped session keeps its whole block, not just a marker. The
            // fold is for reference detail you look up once — id, owner, agent.
            // Why the session is stopped, and the way through to the surface
            // that can unstop it, is the one thing you need WITHOUT going
            // looking for it, and folding it away hid it behind a click at the
            // exact moment it mattered.
            pauseBlock);
    }

    return React.createElement("div", { className: "ps-session-detail-box" },
        React.createElement("button", {
            type: "button",
            className: "ps-session-detail-collapse",
            "aria-expanded": true,
            title: "Hide session details",
            onClick: onToggle,
        }, React.createElement("span", { "aria-hidden": "true" }, "▾"), " Less"),
        // The row above ellipsizes to one line, so this is the only place the
        // whole name is legible. Two lines are RESERVED whether or not they are
        // used, so the box height still cannot move with the selection.
        field("Title", session?.title, "is-title"),
        field("ID", session?.sessionId, "is-id"),
        field("Owner", session?.owner ? formatAdminPrincipalLabel(session.owner) : null),
        // A workflow: five rows of its own in place of Model, Context, Cron, Agent and Children, so the box keeps its
        // ten rows and its height.
        ...(workflow ? [
            field("Workflow", workflow.workflow),
            field("Revision", workflow.revision),
            field("Run", workflow.run),
            startedBy,
            field("Steps", workflow.steps),
        ] : [
            field("Model", model),
            field("Context", context, percent != null && percent >= 85 ? "is-hot" : percent != null && percent >= 70 ? " is-warm" : ""),
            stepOf ? sessionField("Step of", stepOf) : field("Cron", cron, session?.cronActive === true ? "is-armed" : ""),
            field("Agent", session?.agentId),
        ]),
        // "when, and what it is doing" in one row. The status comes from the
        // shared derivation rather than the raw field — see
        // selectSessionStatusSummary for why raw made this flip idle/waiting.
        field("Updated", statusSummary ? `${statusSummary.relative} (${statusSummary.status})` : null),
        workflow ? null : field("Children", children),
        accessField(),
        (() => {
            const sb = sandboxDetail;
            // Worker sessions show no Sandbox row at all.
            if (!sb?.showInDetails) return null;
            const parts = [sb.label];
            // The state comes first: a narrow row cuts the end.
            if (sb.isDetached) parts.unshift("detached");
            else if (sb.computeState) parts.unshift(sb.computeState);
            if (sb.workspaceLabel) parts.push(sb.workspaceLabel);
            if (sb.boundSessionCount != null && sb.boundSessionCount > 0) {
                parts.push(`${sb.boundSessionCount} ${sb.boundSessionCount === 1 ? "session" : "sessions"}`);
            }
            return field("Sandbox", parts.join(" · "), sb.isDetached ? "is-hot" : "");
        })(),
        // Outside the fixed grid above: this one is a sentence, and the grid's
        // whole point is that every row is one clamped line.
        pauseBlock);
}

/**
 * One session row, memoized.
 *
 * The list re-renders whenever the selection moves, but `selectSessionRows`
 * hands back the SAME row object for every row whose inputs did not change, so
 * memoizing here means a keypress reconciles two rows instead of the whole
 * fleet. That only holds while every prop is referentially stable — hence the
 * hoisted click handler and ref setter rather than closures built per row.
 */

// Withhold drag-to-folder on touch screens so finger drags can scroll the list.
function useCoarsePointer() { return useMediaQuery("(pointer: coarse)"); }

const RAIL_ORIGIN_PX = 13;
const RAIL_STEP_PX = 11;
const RAIL_WIDTH_PX = 1.5;
// A nested row's status mark sits ON its deepest rail, so the branch reads as
// one continuous thread with a node per member rather than a stack of
// separate glyphs. Ring, not disc: the ring says "on the thread", and it keeps
// the top-level disc meaning "root" at a glance.
const RAIL_NODE_SIZE_PX = 7;

function railNodeInsetPx(depth) {
    return RAIL_ORIGIN_PX + ((depth - 1) * RAIL_STEP_PX) + (RAIL_WIDTH_PX / 2) - (RAIL_NODE_SIZE_PX / 2);
}

/** Which (row, focus, modal) combination the session list has pulled into view (SessionPane's reveal). */
function revealRowKey(rowId, focused, modalOpen) {
    return `${rowId || ""}\u0001${focused ? 1 : 0}\u0001${modalOpen ? 1 : 0}`;
}

/** The element that pans a session list sideways: its rows' track, or the list itself where it has none (a picker). */
function sessionListSideways(list) {
    return list.querySelector(":scope > .ps-session-list-track") ?? list;
}

/** Plan 3 (R4): the "Terminated" row that holds a session's finished children. A disclosure, never a session. */
function isTerminatedListRow(row) {
    return row?.virtual?.kind === "terminated";
}

const SessionListRow = React.memo(function SessionListRow({
    row, theme, structuredRows, mobile, onRowClick, onToggleChildren = null, setRef, drag,
}) {
    const depth = Math.max(0, row.depth);
    const railStyle = React.useMemo(() => {
        if (depth < 1) return undefined;
        const levels = Array.from({ length: depth }, (_, level) => level);
        return {
            backgroundImage: levels.map(() => "linear-gradient(var(--ps-rail), var(--ps-rail))").join(", "),
            backgroundSize: levels.map(() => `${RAIL_WIDTH_PX}px 100%`).join(", "),
            backgroundPosition: levels.map((level) => `${RAIL_ORIGIN_PX + (level * RAIL_STEP_PX)}px 0`).join(", "),
            backgroundRepeat: "no-repeat",
        };
    }, [depth]);
    const ref = React.useCallback((node) => setRef(row.sessionId, node), [setRef, row.sessionId]);
    const onClick = React.useCallback((event) => onRowClick(event, row), [onRowClick, row]);
    // Pointer-based dragging: HTML5 drag never fired reliably from these
    // <button> rows, and it cannot render the "N sessions" collection ghost
    // or a live destination highlight. Pointer events give both.
    // A folder's drop zone is its WHOLE expanded region — the folder row and
    // every row nested under it — so releasing over a member files alongside
    // that member rather than falling through to "remove from folder".
    //
    // Both sides of this comparison must be the BARE group id: row.sessionId
    // for a folder is the prefixed row id ("group:<uuid>") while overGroupId
    // comes off the DOM as the raw uuid, so matching on sessionId meant the
    // destination highlight never once rendered.
    const dropGroupId = row.groupId || null;
    const inDropZone = Boolean(drag?.dragging && drag.overGroupId && dropGroupId === drag.overGroupId);
    const isDropTarget = inDropZone && Boolean(row.isGroup);
    // The insertion line: a 2px rule above the row the dragged one would land
    // before. Rendered on the ROW rather than as a floating element so it
    // tracks the list as it scrolls, including during auto-scroll.
    const insertBefore = Boolean(drag?.dragging && drag.insertBeforeId === row.sessionId);
    // Dropping at the END of a list: the line goes UNDER the final sibling,
    // because there is no following row to sit above.
    const insertAfter = Boolean(drag?.dragging && drag.insertAfterId && drag.insertAfterId === row.sessionId);
    const terminated = isTerminatedListRow(row);
    const onPointerDown = React.useCallback((event) => {
        // No drag handlers (mobile) → no gesture to claim. Capturing the
        // pointer there would swallow the touch that should scroll the list.
        if (!drag?.onPointerDown) return;
        // A Terminated row is not a session: nothing to drag (Plan 3, R4).
        if (isTerminatedListRow(row)) return;
        if (event.button !== 0) return;
        // Claim the gesture: without this the browser can start a native
        // selection/element drag on the button and never deliver pointermove.
        if (event.currentTarget?.setPointerCapture && event.pointerId != null) {
            try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
        }
        drag.onPointerDown(event, row);
    }, [drag, row]);

    return React.createElement("button", {
        type: "button",
        ref,
        className: `ps-list-button ps-session-list-button${row.active ? " is-selected" : ""}${row.chatOwner ? " is-chat-owner" : ""}${row.selected ? " is-multiselected" : ""}${row.pinned ? " is-pinned" : ""}${inDropZone ? " is-drop-zone" : ""}${isDropTarget ? " is-drop-target" : ""}${insertBefore ? " is-insert-before" : ""}${insertAfter ? " is-insert-after" : ""}${row.depth > 0 ? " is-nested" : ""}${terminated ? " is-terminated-row" : ""}`,
        // Guide rails: one hairline per ancestor level, painted as background
        // images so each row covers its OWN full height and the levels join
        // into continuous lines down the branch. No wrapper element, so the
        // list stays a flat row sequence.
        style: railStyle,
        tabIndex: row.active ? 0 : -1,
        "aria-selected": row.active ? "true" : "false",
        "data-session-id": row.sessionId,
        "data-group-row": row.isGroup ? "1" : undefined,
        // Plan 3: the Terminated row opens and closes; the phone slide-over and the picker read this to treat a tap
        // on it as that, not as a pick.
        "data-terminated-row": terminated ? "1" : undefined,
        "aria-expanded": terminated ? (row.collapsed ? "false" : "true") : undefined,
        // The RAW group id: row ids are prefixed ("group:<uuid>") and the
        // placement API takes the bare uuid. Passing the row id silently
        // targeted a group that does not exist.
        "data-group-id": row.isGroup ? (row.groupId || "") : undefined,
        // Every row that BELONGS to a folder advertises it too, so the hit
        // test can resolve a destination from anywhere in the folder's region.
        "data-drop-group": dropGroupId || undefined,
        // Which sibling list this row sorts in. Reordering only ever compares
        // siblings, so the drop hit-test uses this to tell "put it here" from
        // "file it into that folder": a matching container means reorder, a
        // different one means the folder gesture the drag already had.
        //   ""            top-level session
        //   "folders"     a folder row (folders reorder among themselves)
        //   "g:<uuid>"    a session inside that folder
        // Sub-agents get no key — they are not movable and must not be a
        // drop target for ordering either.
        "data-order-container": row.orderContainer ?? undefined,
        "data-orderable": row.orderable ? "1" : undefined,
        onPointerDown,
        onClick,
        // macOS turns Ctrl+click into a context-menu event, so the click
        // handler never sees it. Treat it as the multi-select modifier the
        // user actually pressed.
        onContextMenu: (event) => {
            if (!event.ctrlKey) return;
            event.preventDefault();
            onRowClick(event, row);
        },
    },
        React.createElement("div", {
            // OF-S2-5-F1: a row that wears the "Has Workflows" mark lays its title, the mark and the rest out in one line.
            className: `ps-line ps-session-row-content${!structuredRows && splitOwnerMark(row.runs) ? " has-owner-mark" : ""}`,
            style: {
                // Nested content starts where its node mark does, so the mark
                // lands centred on the deepest rail and the text clears it.
                paddingInlineStart: depth > 0 ? `${railNodeInsetPx(depth)}px` : "0px",
            },
        },
            React.createElement(SessionRowContent, {
                row, theme, structured: structuredRows, showInlineDetail: mobile,
                // The whole Terminated row is its disclosure: a tap anywhere on it opens or closes it.
                onToggleChildren: row.hasChildren && !row.isGroup && !terminated ? onToggleChildren : null,
            })));
});

/**
 * Portal row prefix: drop the "└ " depth glyph (the guide rail says it, and
 * better — a rail shows a branch that CONTINUES, which the glyph cannot), and
 * lift the status run out so it can be drawn as a dot instead of "~" / "*",
 * which is unreadable without a legend.
 *
 * Both runs are tagged by the selector precisely so a host can do this; the
 * host renders text+colour, ignores the tags, and keeps its glyphs.
 */
function portalRowRuns(runs, theme) {
    if (!Array.isArray(runs)) return { statusColor: null, rest: runs };
    let statusColor = null;
    const rest = [];
    for (const run of runs) {
        if (run?.role === "depth") continue;
        // The Terminated row's ▸/▾ (Plan 3): the portal draws a chevron in the status mark's place instead.
        if (run?.role === "disclosure") continue;
        // The row's own styling already marks selection; drawing the bar too
        // would cost a column and truncate the row early.
        if (run?.role === "selection") continue;
        if (run?.role === "status") {
            statusColor = resolveColor(theme, run.color) || null;
            continue;
        }
        rest.push(run);
    }
    return { statusColor, rest };
}

function StatusDot({ color, node = false }) {
    return React.createElement("span", {
        className: `ps-session-status-dot${node ? " is-node" : ""}`,
        style: color ? (node ? { borderColor: color } : { background: color }) : undefined,
    });
}

/**
 * Owner avatar: a monogram disc, the shape people already read as "who"
 * in a mail client. Colour carries the identity (two-letter initials
 * collide constantly); the ring marks the viewer's own rows.
 *
 * ONE component for both lists — sessions and agent packages — so the same
 * person cannot look like two different people in two panes.
 */
function OwnerAvatar({ badge, size = "sm" }) {
    // The full name on hover, drawn the way the toolbar tooltips are (a
    // fixed-position label portalled to the body) rather than the browser's
    // native title: that one is slow to appear, easy to miss, and styled by
    // the OS rather than the app.
    const [tip, setTip] = React.useState(null);
    const ref = React.useRef(null);
    const tipRef = React.useRef(null);
    React.useLayoutEffect(() => {
        if (!tip || !tipRef.current || typeof window === "undefined") return;
        const half = tipRef.current.offsetWidth / 2;
        const margin = 6;
        tipRef.current.style.left = `${Math.max(half + margin, Math.min(tip.x, window.innerWidth - half - margin))}px`;
    }, [tip]);
    if (!badge) return null;
    const label = badge.isMine ? `${badge.name} (you)` : badge.name;
    const show = () => {
        const el = ref.current;
        if (!el || typeof window === "undefined") return;
        const r = el.getBoundingClientRect();
        const below = r.bottom + 44 < window.innerHeight;
        setTip({ x: r.left + r.width / 2, y: below ? r.bottom + 6 : r.top - 6, placement: below ? "below" : "above" });
    };
    const hide = () => setTip(null);
    return React.createElement(React.Fragment, null,
        React.createElement("span", {
            ref,
            className: `ps-owner-avatar is-${size}${badge.isMine ? " is-mine" : ""}`,
            "data-owner-hue": String(badge.hue ?? 0),
            "aria-label": label,
            onMouseEnter: show,
            onMouseLeave: hide,
            onFocus: show,
            onBlur: hide,
        }, badge.initials),
        tip && typeof document !== "undefined"
            ? createPortal(React.createElement("span", {
                ref: tipRef,
                className: `ps-icon-tooltip is-${tip.placement}`,
                role: "tooltip",
                style: { top: `${tip.y}px` },
            }, label), document.body)
            : null);
}

/**
 * Drop the terminal-only text chips: the portal draws OwnerAvatar instead of the owner chip, and a chip for a Workflow's state
 * (WorkflowStateChip) instead of its words (Workflow Simplified, S2).
 */
function withoutOwnerChip(runs) {
    return Array.isArray(runs) ? runs.filter((run) => !run?.ownerChip && run?.role !== "workflowState") : runs;
}

/**
 * OF-S2-5-F1: a title's runs around the "Has Workflows" mark, so the mark stays on screen right after the title: the title
 * (shrinks, ellipsis), the mark (never shrinks), then the rest (gives way first). Null without a mark.
 */
function splitOwnerMark(runs) {
    const at = Array.isArray(runs) ? runs.findIndex((run) => run?.role === "workflowOwner") : -1;
    return at < 0 ? null : { before: runs.slice(0, at), mark: runs.slice(at, at + 1), after: runs.slice(at + 1) };
}

/** The title text of a row or a header, with the "Has Workflows" mark kept on screen after it (OF-S2-5-F1). */
function TitleTextWithOwnerMark({ runs, theme, textClassName, restClassName }) {
    const split = splitOwnerMark(runs);
    if (!split) return React.createElement("span", { className: textClassName }, React.createElement(Runs, { runs, theme }));
    return React.createElement(React.Fragment, null,
        React.createElement("span", { className: textClassName }, React.createElement(Runs, { runs: split.before, theme })),
        React.createElement(Runs, { runs: split.mark, theme }),
        split.after.length ? React.createElement("span", { className: restClassName }, React.createElement(Runs, { runs: split.after, theme })) : null);
}

/** A Workflow row's own state (S2, 05), as a chip: at the row's end on a phone, after the name on the desktop. */
function WorkflowStateChip({ state }) {
    if (!state?.label) return null;
    return React.createElement("span", { className: `ps-wf-state is-${state.tone} ps-session-row-workflow-state`, "data-state": state.key }, state.label);
}

/**
 * Plan 4 (F1): a desktop row's title runs, split where its suffixes start. `title`: the runs before the first suffix (the
 * name, and the "Has Workflows" mark after it); `suffixes`, in ui/core's order, which the host's line also follows: the
 * Workflow's state ("state", drawn as its chip), the [+N] badge ("badge"), and the runs after them, the pause and timer
 * marks ("marks"). Without a state or a badge there is nothing to split: the marks follow the name in the title.
 */
function splitRowSuffixes(runs) {
    const all = Array.isArray(runs) ? runs.filter((run) => !run?.ownerChip) : [];
    const isSuffix = (run) => run?.role === "workflowState" || run?.role === "collapseBadge";
    const at = all.findIndex(isSuffix);
    if (at < 0) return { title: all, suffixes: [] };
    const suffixes = [];
    for (const run of all.slice(at)) {
        if (run?.role === "workflowState") suffixes.push({ kind: "state" });
        else if (run?.role === "collapseBadge") suffixes.push({ kind: "badge", runs: [run] });
        else if (suffixes.at(-1)?.kind === "marks") suffixes.at(-1).runs.push(run);
        else suffixes.push({ kind: "marks", runs: [run] });
    }
    return { title: all.slice(0, at), suffixes };
}
function SessionRowContent({ row, theme, structured = false, showInlineDetail = false, onToggleChildren = null }) {
    // Sub-agent chevron (phone slide-over). It takes the place of the row's
    // status mark, in the mark's own colour and box, so a parent's title
    // starts where its siblings' do and its mark stays on the guide rail.
    // A span, not a button: the row itself is a <button>. It handles its own
    // tap (a target larger than it looks), so the row does not select or close.
    // The Terminated row (Plan 3, R5) gets the same chevron in the same box, on
    // every screen, as a picture only: the whole row is its disclosure.
    const mark = (statusColor) => (isTerminatedListRow(row)
        ? React.createElement("span", {
            className: `ps-terminated-chevron${row.collapsed ? "" : " is-open"}${row.depth > 0 ? " is-node" : ""}`,
            "aria-hidden": "true",
        }, React.createElement(ChevronGlyph))
        : onToggleChildren
        ? React.createElement("span", {
            className: `ps-session-row-disclosure${row.collapsed ? "" : " is-open"}${row.depth > 0 ? " is-node" : ""}`,
            style: statusColor ? { color: statusColor } : undefined,
            role: "button",
            tabIndex: -1,
            "aria-label": row.collapsed ? "Show sub-agents" : "Hide sub-agents",
            "aria-expanded": row.collapsed ? "false" : "true",
            onPointerDown: (event) => event.stopPropagation(),
            onClick: (event) => {
                event.preventDefault();
                event.stopPropagation();
                onToggleChildren(row);
            },
        }, React.createElement(ChevronGlyph))
        : (statusColor ? React.createElement(StatusDot, { color: statusColor, node: row.depth > 0 }) : null));
    const hasStructuredRuns = structured && Array.isArray(row.titleRuns);
    if (!hasStructuredRuns) {
        if (!Array.isArray(row.runs)) return row.text;
        const plain = portalRowRuns(withoutOwnerChip(row.runs), theme);
        return React.createElement(React.Fragment, null,
            mark(plain.statusColor),
            React.createElement(OwnerAvatar, { badge: row.ownerBadge }),
            React.createElement(SessionCanvasMark, { mark: row.canvasMark }),
            React.createElement(TitleTextWithOwnerMark, { runs: plain.rest, theme, textClassName: "ps-session-row-title__text",
                restClassName: "ps-session-row-title__rest" }),
            React.createElement(WorkflowStateChip, { state: row.chrome?.workflowState }));
    }

    // Dense row: one line, and id · time · model · ctx live in the panel's
    // detail box rather than unfolding under the row, so selecting a session
    // no longer reflows the list.
    // Plan 4 (F1): nothing is cut. The full title, then its suffixes inline in
    // ui/core's order (the Workflows mark, the state chip, the [+N] badge, the
    // pause and timer marks), then the context %, at the column's right edge
    // when the row fits (CSS). The [+N] badge is still drawn as its own element
    // (its role tag), which the Terminated row shares (Plan 3, R5).
    const split = splitRowSuffixes(row.titleRuns);
    const title = portalRowRuns(split.title, theme);
    const workflowState = row.chrome?.workflowState?.label ? row.chrome.workflowState : null;
    // A state with no run of its own still shows, right after the title.
    const suffixes = workflowState && !split.suffixes.some((part) => part.kind === "state")
        ? [{ kind: "state" }, ...split.suffixes] : split.suffixes;
    // OF-S2-5-F1: the "Has Workflows" mark sits right after the title.
    const ownerMark = splitOwnerMark(title.rest) !== null;
    const ctxRuns = Array.isArray(row.ctxRuns) ? row.ctxRuns : [];
    const hasCtx = ctxRuns.length > 0;
    // The Terminated row (Plan 3, R8) has no ctx, but keeps its parent's ctx column's place. The text that sizes the
    // space is generated content: never shown, read, copied or matched.
    const ctxSpace = !hasCtx && typeof row.ctxSpace === "string" && row.ctxSpace ? row.ctxSpace : null;
    // Mobile keeps the inline unfold under the selected row (no detail box).
    const detailRuns = Array.isArray(row.detailRuns)
        ? row.detailRuns
        : (Array.isArray(row.selectedMetaRuns) ? row.selectedMetaRuns : []);
    const hasDetail = showInlineDetail && row.active && detailRuns.length > 0;

    return React.createElement(React.Fragment, null,
        React.createElement("div", { className: `ps-session-row-line${workflowState ? " has-workflow-state" : ""}` },
            React.createElement("div", { className: `ps-session-row-title${ownerMark ? " has-owner-mark" : ""}` },
                mark(title.statusColor),
                React.createElement(OwnerAvatar, { badge: row.ownerBadge }),
                React.createElement(SessionCanvasMark, { mark: row.canvasMark }),
                // Runs wrapped in ONE element: the title is a flex row so the
                // avatar centres against the text, and the runs keep normal
                // inline flow inside the wrapper. Flexing the runs directly
                // collapses the whitespace BETWEEN them and silently narrows
                // the title (measured: 225.8px → 210.8px).
                React.createElement(TitleTextWithOwnerMark, { runs: title.rest, theme, textClassName: "ps-session-row-title__text",
                    restClassName: "ps-session-row-title__rest" })),
            ...suffixes.map((part, index) => (part.kind === "state"
                ? React.createElement(WorkflowStateChip, { key: `state-${index}`, state: workflowState })
                : React.createElement(part.kind === "badge" ? "div" : "span", {
                    key: `${part.kind}-${index}`,
                    className: part.kind === "badge" ? "ps-session-row-badge" : "ps-session-row-marks",
                }, React.createElement(Runs, { runs: part.runs, theme })))),
            hasCtx
                ? React.createElement("div", { className: "ps-session-row-ctx" },
                    React.createElement(Runs, { runs: ctxRuns, theme }))
                : ctxSpace
                ? React.createElement("div", { className: "ps-session-row-ctx is-space", "aria-hidden": "true", "data-space": ctxSpace })
                : null),
        hasDetail
            ? React.createElement("div", { className: "ps-session-row-detail" },
                React.createElement(Runs, { runs: detailRuns, theme }))
            : null);
}

/**
 * Reuse the previous value when a freshly computed one is deep-equal.
 *
 * The session poll rebuilds sessions.byId whenever ANY session's updatedAt or
 * iteration count moves, which invalidates every downstream memo and re-renders
 * the whole list — visibly, every poll — even though the rows that are actually
 * displayed did not change. Comparing the rendered result and keeping the old
 * reference stops the churn at the render boundary, without having to chase
 * which upstream field ticked.
 *
 * Sized for lists of tens of rows: the comparison is far cheaper than the
 * reconciliation it avoids.
 */
function useStableValue(value) {
    const ref = React.useRef(value);
    const previousJson = React.useRef(null);
    const nextJson = React.useMemo(() => {
        try {
            return JSON.stringify(value);
        } catch {
            return null;   // unserializable: never claim equality
        }
    }, [value]);
    if (nextJson === null || previousJson.current !== nextJson) {
        previousJson.current = nextJson;
        ref.current = value;
    }
    return ref.current;
}

const SessionSearchControl = React.memo(function SessionSearchControl({ query = "", onQuery, matchCount = 0, mobile = false, expanded = false, onOpen, onClose, triggerRef, listRef = null }) {
    // Keep typing local: expensive list filtering and external-store updates
    // must never be part of the input's immediate render path.
    const [draft, setDraft] = React.useState(query);
    const timer = React.useRef(null);
    const published = React.useRef(query);
    const composing = React.useRef(false);
    const onQueryRef = React.useRef(onQuery);
    onQueryRef.current = onQuery;
    const cancel = () => { clearTimeout(timer.current); timer.current = null; };
    const publish = value => { cancel(); published.current = value; onQueryRef.current?.(value); };
    const schedule = value => {
        cancel();
        if (!composing.current) timer.current = setTimeout(() => publish(value), 150);
    };
    React.useEffect(() => () => clearTimeout(timer.current), []);
    React.useEffect(() => {
        // An acknowledgement of our prior edit must not erase newer typing.
        if (query === published.current) return;
        cancel(); published.current = query; setDraft(query);
    }, [query]);
    const inputRef = React.useRef(null);
    const closeOrClear = () => {
        if (draft || query) { setDraft(""); publish(""); }
        else onClose?.();
    };
    const resultLabel = draft !== query ? "Searching…" : draft
        ? `${matchCount} ${matchCount === 1 ? "match" : "matches"}` : "";
    return React.createElement("div", {
        className: `ps-session-search${expanded ? " is-open" : ""}`,
        "data-session-search": "true",
    },
    mobile ? React.createElement("button", {
        type: "button",
        className: "ps-session-search-trigger",
        ref: triggerRef,
        "aria-expanded": expanded,
        "aria-label": "Search sessions",
        title: "Search sessions",
        onClick: onOpen,
    }, React.createElement(SearchGlyph)) : null,
    React.createElement("div", { className: "ps-session-search-fields" },
        React.createElement(SearchGlyph),
        React.createElement("input", {
            ref: inputRef,
            type: "text",
            inputMode: "search",
            "aria-label": "Find a session",
            placeholder: "Find a session…",
            value: draft,
            onChange: event => { const value = event.target.value; setDraft(value); schedule(value); },
            onCompositionStart: () => { composing.current = true; cancel(); },
            onCompositionEnd: event => { composing.current = false; schedule(event.currentTarget.value); },
            onKeyDown: (event) => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    closeOrClear();
                    return;
                }
                if (event.key !== "ArrowDown") return;
                event.preventDefault();
                if (draft !== query) publish(draft);
                requestAnimationFrame(() => listRef?.current?.querySelector?.(".ps-session-list-button")?.focus({ preventScroll: true }));
            },
        }),
        resultLabel ? React.createElement("span", {
            className: "ps-session-search-count",
            role: "status",
            "aria-live": "polite",
        }, resultLabel) : null,
        draft ? React.createElement("button", {
            type: "button",
            className: "ps-session-search-clear",
            "aria-label": draft ? "Clear session search" : "Close session search",
            title: draft ? "Clear" : "Close",
            onClick: closeOrClear,
        }, "×") : null));
});

const EMPTY_PICKER_SELECTION = Object.freeze([]);

function SessionPane({ controller, actions = null, panelClassName = "", structuredRows = false, showDetailBox = null, selection = null, actionsOnly = false, actionsHost = null, onAction = null, onDialogChange = null, rowDisclosure = false }) {
    // Mobile keeps its inline detail line and normally gets no detail box — a
    // reserved footer would eat a meaningful slice of a phone screen. The
    // sessions-ONLY layout is the exception: it has the whole screen and the
    // detail box is the point of asking for it.
    const isMobilePane = String(panelClassName).includes("ps-mobile-session-pane");
    const compactSearch = useMediaQuery(MOBILE_MEDIA_QUERY);
    const [searchOpen, setSearchOpen] = React.useState(false);
    const searchOverlay = compactSearch && searchOpen;
    const searchDialogRef = React.useRef(null);
    const searchTriggerRef = React.useRef(null);
    // On a touch screen the list scrolls natively: the system's own momentum,
    // at the display's refresh rate, on the compositor.
    const sessionListRef = React.useRef(null);
    // Selection reverts to plain taps wherever the primary input is a finger:
    // the mobile pane, and the chat-focus overlay's list on a phone. Matches
    // the `(pointer: fine)` guard on touch-action in the stylesheet.
    // Called unconditionally — `isMobilePane || useCoarsePointer()` skipped
    // the hook whenever the left side was true, which is a hooks-order bug
    // waiting for panelClassName to change under a mounted pane.
    const coarsePointer = useCoarsePointer();
    const touchInput = isMobilePane || coarsePointer;
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const detailCollapsed = useControllerSelector(
        controller,
        (state) => Boolean(state.ui.sessionDetailCollapsed),
    );
    const sessionButtonRefs = React.useRef(new Map());
    const controllerViewState = useControllerSelector(controller, (state) => ({
        branding: state.branding,
        activeSessionId: state.sessions.activeSessionId,
        sessionsById: state.sessions.byId,
        sessionsFlat: state.sessions.flat,
        filterQuery: state.sessions.filterQuery || "",
        ownerFilter: state.sessions.ownerFilter,
        pinnedIds: state.sessions.pinnedIds,
        manualOrder: state.sessions.manualOrder,
        sortMode: state.sessions.sortMode,
        sortSnapshot: state.sessions.sortSnapshot,
        selectedIds: state.sessions.selectedIds,
        selectMode: state.sessions.selectMode,
        auth: state.auth,
        connectionMode: state.connection?.mode || "local",
        modalOpen: Boolean(state.ui.modal),
        focused: state.ui.focusRegion === "sessions",
        // Clicking empty space clears the list highlight; the row VM reads it,
        // so the reconstruction below must carry it or the click does nothing
        // visible (the same omission that blinded the Node Map).
        listDeselected: Boolean(state.sessions.listDeselected),
        // The canvas markers read these. This synthetic state is exactly the
        // trap the branding comment below describes: omit a slice here and
        // every row computes as if it were empty — the markers were null on
        // every row until these two lines existed.
        canvasBySessionId: state.canvas?.bySessionId,
        canvasPrefs: state.canvas?.prefs,
        // Why a waiting session is waiting. Same trap as the canvas slices
        // above: omit it and every row computes as if nothing were paused, and
        // three sessions stopped for three different reasons all read
        // "waiting".
        budgetPaused: state.budget?.paused,
        // Workflow Simplified (S2, S4): the selected Workflow row takes the highlight, and a Workflow row reads its
        // state from its read model. Same trap again: omit them and every row computes as if neither existed.
        workflowRowId: state.sessions.workflowRowId ?? null,
        // Plan 3 (R11): the Terminated row the keyboard moved onto takes the highlight. Same trap: omit it and the row
        // never shows it.
        selectedTerminatedRowId: state.sessions.selectedTerminatedRowId ?? null,
        workflowViews: state.ui.workflowViews,
        // OF-S2-5: the sessions' definitions read here. Same trap again: without them the "Has Workflows" mark never drew.
        sessionDefinitions: state.ui.sessionDefinitions,
        // Agent display titles order a named agent session's title (the
        // person's title first). Same trap again: leave it out and every
        // "DeepWiki Code Explorer: <title>" row keeps the agent name first.
        agentTitles: state.agentTitles,
    }), shallowEqualObject);
    // Picker state is local React state, not controller state. Reading these
    // props inside the subscription selector delays changes until the next
    // unrelated store notification (sometimes seconds later).
    const viewState = selection ? { ...controllerViewState,
        activeSessionId: selection.sessionId, workflowRowId: null, selectedTerminatedRowId: null, filterQuery: selection.query || "",
        selectedIds: EMPTY_PICKER_SELECTION, selectMode: false, focused: true,
        listDeselected: !selection.sessionId,
    } : controllerViewState;
    const computedRows = React.useMemo(() => selectSessionRows({
        sessions: {
            activeSessionId: viewState.activeSessionId,
            byId: viewState.sessionsById,
            flat: viewState.sessionsFlat,
            filterQuery: viewState.filterQuery,
            ownerFilter: viewState.ownerFilter,
            pinnedIds: viewState.pinnedIds,
            manualOrder: viewState.manualOrder,
            sortMode: viewState.sortMode,
            sortSnapshot: viewState.sortSnapshot,
            selectedIds: viewState.selectedIds,
            selectMode: viewState.selectMode,
            listDeselected: viewState.listDeselected,
            workflowRowId: viewState.workflowRowId,
            selectedTerminatedRowId: viewState.selectedTerminatedRowId,
        },
        ui: { workflowViews: viewState.workflowViews, sessionDefinitions: viewState.sessionDefinitions },
        auth: viewState.auth,
        connection: {
            mode: viewState.connectionMode,
        },
        // The root system session renders as the deployment's branding title.
        // Omitting this made the list fall back to "PilotSwarm" on a branded
        // deployment, while the controller's own calls (which pass real state)
        // produced the branded name.
        branding: viewState.branding,
        canvas: {
            bySessionId: viewState.canvasBySessionId,
            prefs: viewState.canvasPrefs,
        },
        budget: { paused: viewState.budgetPaused },
        agentTitles: viewState.agentTitles,
    }), [viewState.activeSessionId, viewState.workflowRowId, viewState.selectedTerminatedRowId, viewState.workflowViews, viewState.sessionDefinitions, viewState.auth, viewState.branding, viewState.budgetPaused, viewState.canvasBySessionId, viewState.canvasPrefs, viewState.connectionMode, viewState.filterQuery, viewState.listDeselected, viewState.ownerFilter, viewState.pinnedIds, viewState.manualOrder, viewState.sortMode, viewState.sortSnapshot, viewState.selectedIds, viewState.selectMode, viewState.sessionsById, viewState.sessionsFlat, viewState.agentTitles]);
    // Hold the previous rows when a poll produced identical output.
    const rows = useStableValue(computedRows);
    const searchScrollRef = React.useRef({ top: 0, left: 0, restore: false });
    const searchEnvRef = React.useRef(null);
    searchEnvRef.current = {
        query: viewState.filterQuery,
        setQuery: selection ? selection.onQuery : (value) => controller.setSessionFilterQuery(value),
    };
    const setSearchQuery = React.useCallback((value) => {
        const next = String(value || "");
        const current = String(searchEnvRef.current?.query || "");
        const list = sessionListRef.current;
        if (!current.trim() && next.trim() && list) {
            // Sideways, the rows' track scrolls (Plan 4, F4), not the list.
            searchScrollRef.current = { top: list.scrollTop, left: sessionListSideways(list).scrollLeft, restore: false };
        } else if (current.trim() && !next.trim()) {
            searchScrollRef.current.restore = true;
        }
        searchEnvRef.current?.setQuery?.(next);
    }, []);
    const closeSearch = React.useCallback(() => {
        setSearchOpen(false);
        setSearchQuery("");
        requestAnimationFrame(() => searchTriggerRef.current?.focus({ preventScroll: true }));
    }, [setSearchQuery]);
    React.useLayoutEffect(() => {
        const dialog = searchDialogRef.current;
        if (!searchOverlay || !dialog) return undefined;
        const viewport = window.visualViewport;
        const resize = () => {
            dialog.style.top = `${(viewport?.offsetTop || 0) + 8}px`;
            dialog.style.left = `${(viewport?.offsetLeft || 0) + 8}px`;
            dialog.style.width = `${(viewport?.width || window.innerWidth) - 16}px`;
            dialog.style.height = `${(viewport?.height || window.innerHeight) - 16}px`;
        };
        resize();
        dialog.showModal();
        dialog.querySelector("input")?.focus({ preventScroll: true });
        viewport?.addEventListener("resize", resize);
        viewport?.addEventListener("scroll", resize);
        window.addEventListener("resize", resize);
        return () => {
            viewport?.removeEventListener("resize", resize);
            viewport?.removeEventListener("scroll", resize);
            window.removeEventListener("resize", resize);
            dialog.close();
        };
    }, [searchOverlay]);
    React.useEffect(() => { if (!compactSearch) setSearchOpen(false); }, [compactSearch]);
    React.useLayoutEffect(() => {
        if (viewState.filterQuery || !searchScrollRef.current.restore || !sessionListRef.current) return;
        sessionListRef.current.scrollTop = searchScrollRef.current.top;
        sessionListSideways(sessionListRef.current).scrollLeft = searchScrollRef.current.left;
        searchScrollRef.current.restore = false;
    }, [rows, viewState.filterQuery]);
    const searchMatchCount = viewState.filterQuery
        ? rows.reduce((count, row) => count + (row.searchMatch ? 1 : 0), 0)
        : 0;
    // The session the list's buttons act on: the highlighted row, which is a selected Workflow row when there is one
    // (Workflow Simplified, S9), else the active session.
    const highlightedId = workflowHighlightedSessionId({
        activeSessionId: viewState.activeSessionId,
        workflowRowId: viewState.workflowRowId,
        byId: viewState.sessionsById,
    });
    const activeSession = highlightedId
        ? viewState.sessionsById[highlightedId] || null
        : null;
    // The row carries the computed child badge; the raw session does not.
    const activeRow = viewState.activeSessionId
        ? rows.find((r) => r.sessionId === viewState.activeSessionId) || null
        : null;
    // "Manage session" combines rename, model, and sharing in one tabbed modal
    // (opened from the toolbar so the composer chrome stays minimal, esp. on
    // mobile). Rename and sharing are owner/admin-only (session:manage /
    // session:share), so the button is disabled for anyone else — the server
    // enforces too, but a disabled button is clearer than a 403.
    const [manageOpen, setManageOpen] = React.useState(false);
    const [linkModal, setLinkModal] = React.useState(null); // { url, warn } | null
    // The model picker is a separate (controller-owned) modal that would render
    // behind the Manage modal, so we close Manage while it is open and reopen
    // it when the picker closes — cancelling returns the user to Manage.
    const reopenManageRef = React.useRef(false);
    // The switch-model flow is multi-step (model → reasoning effort → context
    // tier); watch every step so Manage doesn't reopen between them. It reopens
    // only when the whole flow ends, and only if the switch was NOT applied
    // (cancel returns to Manage; confirm closes everything).
    const MODEL_FLOW_MODALS = ["modelPicker", "reasoningEffortPicker", "contextTierPicker"];
    const modelFlowOpen = useControllerSelector(controller, (state) => MODEL_FLOW_MODALS.includes(state.ui.modal?.type));
    React.useEffect(() => {
        if (!modelFlowOpen && reopenManageRef.current) {
            reopenManageRef.current = false;
            setManageOpen(true);
        }
    }, [modelFlowOpen]);
    React.useEffect(() => { onDialogChange?.(manageOpen || Boolean(linkModal) || modelFlowOpen); }, [manageOpen, linkModal, modelFlowOpen, onDialogChange]);
    const requestSwitchModel = () => {
        reopenManageRef.current = true;
        setManageOpen(false);
        controller.openSwitchModelPicker(() => {
            // Applied (not cancelled): close everything, don't reopen Manage.
            reopenManageRef.current = false;
        }).then(() => {
            // If the picker never actually opened (e.g. unsupported transport),
            // don't strand the Manage modal closed with no way back.
            if (!MODEL_FLOW_MODALS.includes(controller.getState().ui.modal?.type) && reopenManageRef.current) {
                reopenManageRef.current = false;
                setManageOpen(true);
            }
        }).catch((err) => {
            reopenManageRef.current = false;
            setManageOpen(true);
            controller.dispatch({ type: "ui/status", text: err?.message || String(err) || "Failed to switch model" });
        });
    };
    const authPrincipal = viewState.auth?.principal || null;
    const viewerRole = viewState.auth?.authorization?.role;
    const isAdminViewer = viewerRole === "admin" || viewerRole === "anonymous";
    const resourceAdminViewer = isAdminViewer && viewState.auth?.adminScope !== "cluster";
    const ownsActiveSession = Boolean(
        activeSession?.owner
        && authPrincipal
        && String(activeSession.owner.provider) === String(authPrincipal.provider)
        && String(activeSession.owner.subject) === String(authPrincipal.subject),
    );
    // System sessions are ADMIN-modifiable and read-only for everyone else —
    // which is exactly what the server already enforces in
    // evaluateSessionAccess: an admin passes every class, and for a non-admin
    // a system session allows read and refuses every write with "System
    // sessions are managed by administrators."
    //
    // This gate used to be STRICTER than the server, excluding isSystem for
    // everybody, so an admin who was entitled to rename or re-model the
    // sweeper had the button disabled with no way to reach the capability.
    // Client and server now agree; the server remains the enforcement point.
    const canModifyActiveSession = Boolean(
        activeSession && !activeSession.isGroup
        && (activeSession.isSystem
            ? isAdminViewer
            // An admin has no special access to a session that uses another person's sign-in.
            : ((resourceAdminViewer && activeSession.identityMode !== "user") || ownsActiveSession)),
    );
    const selectedCount = Array.isArray(viewState.selectedIds) ? viewState.selectedIds.length : 0;
    const isBulkSelection = selectedCount > 1;
    // A folder has none of the session-manage surface — no model, no sharing,
    // no visibility — which is why canModifyActiveSession excludes groups. But
    // it does have a TITLE, and the rename modal already routes groups to
    // updateSessionGroup. Renaming is the one manage action a folder supports.
    // Session groups are private per-user organisation, so a folder you can
    // see is a folder you own; there is no separate ownership check to make.
    const canRenameActiveGroup = Boolean(activeSession?.isGroup && !isBulkSelection);
    const canPinActiveSession = Boolean(
        activeSession
        && !activeSession.isSystem
        && (activeSession.isGroup || (!activeSession.parentSessionId && !activeSession.groupId)),
    );
    const isActivePinned = Boolean(
        activeSession
        && Array.isArray(viewState.pinnedIds)
        && viewState.pinnedIds.includes(activeSession.sessionId),
    );
    const activeGroupCanDelete = Boolean(activeSession?.isGroup && Number(activeSession.memberCount || 0) === 0);
    const canTerminate = isBulkSelection
        ? Array.isArray(viewState.selectedIds) && viewState.selectedIds.some((id) => {
            const s = viewState.sessionsById[id];
            return s && !s.isSystem && !s.isGroup;
        })
        : activeSession?.isGroup ? true : Boolean(activeSession);
    const hasExplicitSelection = selectedCount > 0;
    // Mirrors getMovableGroupSessionSelection: after an empty-space click the
    // active session still drives chat and the inspector, but it is no longer
    // a LIST selection, so the folder button must not act on it.
    const activeIsGroupable = Boolean(
        activeSession && !viewState.listDeselected
        && !activeSession.isSystem && !activeSession.isGroup && !activeSession.parentSessionId,
    );
    const groupableIds = hasExplicitSelection
        ? viewState.selectedIds.filter((id) => {
            const session = viewState.sessionsById[id];
            return session && !session.isSystem && !session.isGroup && !session.parentSessionId;
        })
        : (activeIsGroupable ? [activeSession.sessionId] : []);
    // The folder button is never disabled: with nothing to move it makes an
    // empty folder to drag into, which is the natural way to get one at all.
    const combinedPanelClassName = `ps-session-pane${panelClassName ? ` ${panelClassName}` : ""}`;
    // The click handler must be referentially stable or every memoized row
    // re-renders on each keypress, defeating the point. It reads the current
    // rows/viewState from a ref that is refreshed on every render instead of
    // closing over them.
    const clickEnv = React.useRef(null);
    const selectionRangeAnchorRef = React.useRef(null);
    const selectionRangeNavigationRef = React.useRef(null);
    const visibleSessionIds = React.useMemo(() => new Set(rows
        .filter((row) => !isTerminatedListRow(row))
        .map((row) => row.sessionId)), [rows]);
    const selectionRangeNavigation = `${viewState.activeSessionId || ""}\0${viewState.workflowRowId || ""}`;
    React.useEffect(() => {
        if (selectionRangeNavigationRef.current === null) {
            selectionRangeNavigationRef.current = selectionRangeNavigation;
        } else if (selectionRangeNavigationRef.current !== selectionRangeNavigation) {
            selectionRangeNavigationRef.current = selectionRangeNavigation;
            selectionRangeAnchorRef.current = null;
        }
        const anchor = selectionRangeAnchorRef.current;
        if (anchor && (!viewState.selectMode || !visibleSessionIds.has(anchor))) {
            selectionRangeAnchorRef.current = null;
        }
    }, [selectionRangeNavigation, viewState.selectMode, visibleSessionIds]);
    clickEnv.current = { rows, viewState, controller, selection, searchOverlay, closeSearch };
    // ── Drag sessions into / out of groups ────────────────────────────
    // Pointer-driven so it works from <button> rows, can render a collection
    // ghost for a multi-selection, and can highlight the destination folder.
    const [dragState, setDragState] = React.useState({ dragging: false, ids: [], titles: [], overGroupId: null, insertBeforeId: undefined, insertAfterId: null, x: 0, y: 0 });
    const dragRef = React.useRef(null);

    /**
     * Scroll the list when the pointer nears its edge, so a row can be dragged
     * somewhere that is not currently on screen. Speed ramps with how deep
     * into the edge zone the pointer is — a fixed step is either too slow to
     * cross a long list or too fast to land precisely.
     */
    const autoScrollRef = React.useRef(null);
    const stopAutoScroll = React.useCallback(() => {
        if (autoScrollRef.current == null) return;
        cancelAnimationFrame(autoScrollRef.current);
        autoScrollRef.current = null;
    }, []);
    /**
     * The element that actually scrolls the session list.
     *
     * Walked up from the list itself rather than resolved from the pointer:
     * `[data-session-scroll]` is only stamped on the pane while it holds
     * focus, and the pane and the list inside it BOTH declare overflow — which
     * of the two really scrolls depends on how the flex layout resolved. The
     * old lookup could land on the one whose scrollHeight equals its
     * clientHeight, where `scrollTop +=` is silently a no-op and the list just
     * sat there while you dragged past its edge.
     */
    const findSessionScroller = React.useCallback(() => {
        let node = sessionListRef.current;
        while (node && node !== document.body) {
            const overflowY = window.getComputedStyle(node).overflowY;
            if (/(auto|scroll|overlay)/.test(overflowY) && node.scrollHeight - node.clientHeight > 1) {
                return node;
            }
            node = node.parentElement;
        }
        return null;
    }, []);

    const updateAutoScroll = React.useCallback((x, y) => {
        const EDGE_PX = 48;
        const MAX_STEP_PX = 14;
        const scroller = findSessionScroller();
        if (!scroller) { stopAutoScroll(); return; }
        const box = scroller.getBoundingClientRect();
        let step = 0;
        // Each branch's own guard already makes its numerator positive, and
        // Math.min caps the ramp at full speed — so dragging PAST the edge, the
        // case this exists for, keeps scrolling at MAX_STEP rather than
        // accelerating without bound.
        if (y < box.top + EDGE_PX) {
            step = -MAX_STEP_PX * Math.min(1, (box.top + EDGE_PX - y) / EDGE_PX);
        } else if (y > box.bottom - EDGE_PX) {
            step = MAX_STEP_PX * Math.min(1, (y - (box.bottom - EDGE_PX)) / EDGE_PX);
        }
        // Record the step BEFORE the early-out: the loop reads it every frame,
        // so it has to be refreshed on each move or the scroll would keep the
        // speed (and direction) it had when the pointer first entered the edge.
        if (dragRef.current) dragRef.current.autoScrollStep = step;
        if (!dragRef.current) { stopAutoScroll(); return; }
        if (autoScrollRef.current != null) return; // loop already running
        const tick = () => {
            const pending = dragRef.current;
            if (!pending || !pending.autoScrollStep) { stopAutoScroll(); return; }
            scroller.scrollTop += pending.autoScrollStep;
            autoScrollRef.current = requestAnimationFrame(tick);
        };
        autoScrollRef.current = requestAnimationFrame(tick);
    }, [findSessionScroller, stopAutoScroll]);

    const finishDrag = React.useCallback((commit) => {
        const pending = dragRef.current;
        dragRef.current = null;
        stopAutoScroll();
        setDragState({ dragging: false, ids: [], titles: [], overGroupId: null, insertBeforeId: undefined, insertAfterId: null, x: 0, y: 0 });
        if (!commit || !pending?.started || pending.ids.length === 0) return;
        // Released inside the row's own sibling list → a placement, which is a
        // local preference: the reducer reorders and the profile write that
        // follows persists it, so it roams to the user's other surfaces.
        if (pending.intent === "reorder") {
            controller.dispatch({
                type: "sessions/reorder",
                sessionId: pending.ids[0],
                beforeSessionId: pending.beforeSessionId,
            });
            return;
        }
        // file → into that folder; unfile → out of the one it is in. Any
        // other outcome is not a move at all and must do nothing: falling
        // through here used to un-file rows on a drop that meant nothing.
        if (pending.intent !== "file" && pending.intent !== "unfile") return;
        controller.moveSessionsToGroup(pending.overGroupId, pending.ids).catch((error) => {
            controller.dispatch({ type: "ui/status", text: `Move failed: ${error?.message || error}` });
        });
    }, [controller, stopAutoScroll]);

    // Resolve a destination folder from a point. Any row inside the folder's
    // expanded region answers, not just the folder row itself: aiming at a
    // single 20px row to file something is needlessly fiddly, and releasing
    // over a member obviously means "put it in there too".
    const resolveDropGroup = React.useCallback((x, y) => {
        if (typeof x !== "number" || typeof y !== "number") return null;
        const el = document.elementFromPoint(x, y);
        const zone = el?.closest?.("[data-drop-group]") || null;
        return zone?.getAttribute("data-drop-group") || null;
    }, []);

    /**
     * Resolve a REORDER destination: which row the dragged one should land
     * before, within its own sibling list.
     *
     * Only rows sharing the dragged row's container answer — that is what
     * separates "put it here" from the folder-filing gesture, and it is why a
     * drag inside a folder reorders instead of re-filing into the folder it
     * is already in. Above a row's midpoint drops before it, below drops
     * after; past the last sibling drops at the end (null).
     */

    const resolveReorderTarget = React.useCallback((x, y, container, draggedId) => {
        if (typeof x !== "number" || typeof y !== "number" || container == null) return undefined;
        const siblings = Array.from(
            document.querySelectorAll(`[data-order-container="${CSS.escape(container)}"][data-orderable="1"]`),
        );
        if (siblings.length === 0) return undefined;
        for (const el of siblings) {
            const box = el.getBoundingClientRect();
            if (y < box.top + (box.height / 2)) {
                return { before: el.getAttribute("data-session-id") || null, after: null };
            }
        }
        // Below every sibling ⇒ land last. There is no row to draw a line
        // ABOVE, so anchor one BELOW the final sibling instead — without it
        // the one destination that has no "next row" is also the one with no
        // feedback, and the drop looks like it will do nothing.
        const last = siblings[siblings.length - 1];
        const lastId = last?.getAttribute("data-session-id") || null;
        return { before: null, after: lastId && lastId !== draggedId ? lastId : null };
    }, []);

    /**
     * Decide which gesture a point means. ONE function, called from both the
     * move handler and the release handler — deciding it twice, in two places,
     * let the release contradict the highlight the user was looking at.
     *
     *   file    pointer is inside a folder the row is not already in
     *   unfile  row lives in a folder and the pointer is outside every folder
     *   reorder anything else: same folder, or a top-level row over the list
     *
     * Filing must be tested FIRST. A reorder target can be resolved almost
     * anywhere in the list, so letting reorder win meant overGroupId was
     * always cleared and dropping into a folder never once happened.
     */
    const resolveDropIntent = React.useCallback((x, y, pending) => {
        const overGroupId = resolveDropGroup(x, y);
        // A FOLDER has a groupId of its own — its own id. Feeding that through
        // the filing branches below meant every position in the list resolved
        // to "file into that other folder" or "take it out of itself", and a
        // folder could never once be reordered. Folders nest in nothing, so
        // reorder is the only gesture they have.
        if (pending?.isGroup) {
            const target = pending.ids.length === 1
                ? resolveReorderTarget(x, y, pending.container, pending.ids[0])
                : undefined;
            if (target === undefined) return { kind: "none", overGroupId: null, before: undefined, after: null };
            return { kind: "reorder", overGroupId: null, before: target.before, after: target.after };
        }
        const ownGroupId = pending?.ownGroupId || null;
        if (overGroupId && overGroupId !== ownGroupId) {
            return { kind: "file", overGroupId, before: undefined, after: null };
        }
        if (!overGroupId && ownGroupId) {
            return { kind: "unfile", overGroupId: null, before: undefined, after: null };
        }
        const canReorder = pending?.orderable && pending.ids.length === 1;
        const target = canReorder
            ? resolveReorderTarget(x, y, pending.container, pending.ids[0])
            : undefined;
        if (target === undefined) {
            // Nothing to reorder against (multi-select, or an empty list):
            // fall back to the folder gesture the drag always had.
            return { kind: overGroupId ? "file" : "none", overGroupId, before: undefined, after: null };
        }
        return { kind: "reorder", overGroupId: null, before: target.before, after: target.after };
    }, [resolveDropGroup, resolveReorderTarget]);


    React.useEffect(() => {
        if (!dragState.dragging) return undefined;
        const onMove = (event) => {
            const pending = dragRef.current;
            if (!pending) return;
            const intent = resolveDropIntent(event.clientX, event.clientY, pending);
            // A reorder is offered only INSIDE the row's own sibling list, and
            // only for a single row: dropping a multi-selection between two
            // rows has no obvious meaning, whereas filing several at once into
            // a folder does. Reorder wins over filing when the pointer is
            // within the row's own container, which is what lets a member be
            // rearranged inside the folder it already lives in.
            pending.intent = intent.kind;
            pending.overGroupId = intent.overGroupId;
            pending.beforeSessionId = intent.before;
            updateAutoScroll(event.clientX, event.clientY);
            // The copy cursor means "this will go INTO something" — a folder.
            // A reorder is not a copy and has its own indicator (the insertion
            // line), so lighting this for reorders showed folder affordances,
            // and folder wording, everywhere in the list.
            document.body.classList.toggle("ps-drop-ok", intent.kind === "file");
            setDragState((cur) => ({
                ...cur,
                intent: intent.kind,
                overGroupId: intent.overGroupId,
                insertBeforeId: intent.before,
                insertAfterId: intent.after,
                x: event.clientX,
                y: event.clientY,
            }));
        };
        // Resolve the target from the RELEASE coordinates. Relying on the last
        // pointermove the effect happened to process made the drop depend on
        // event timing: a fast drag committed with a stale (usually null)
        // target, which the API then read as "remove from folder" — the drag
        // appeared to do nothing at all.
        const onUp = (event) => {
            const pending = dragRef.current;
            if (pending && typeof event?.clientX === "number") {
                // Re-decide the WHOLE gesture, not just the folder: recomputing
                // one half let the release contradict the highlight the user
                // was looking at.
                const intent = resolveDropIntent(event.clientX, event.clientY, pending);
                pending.intent = intent.kind;
                pending.overGroupId = intent.overGroupId;
                pending.beforeSessionId = intent.before;
            }
            finishDrag(true);
        };
        // Named + removed: an anonymous pointercancel listener leaked one stale
        // closure PER DRAG, and the next drag's cancel event fired all of them,
        // aborting it. First drag worked, every one after it died.
        const onCancel = () => finishDrag(false);
        const onKey = (event) => { if (event.key === "Escape") finishDrag(false); };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        window.addEventListener("keydown", onKey);
        document.body.classList.add("ps-dragging-sessions");
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            window.removeEventListener("keydown", onKey);
            document.body.classList.remove("ps-dragging-sessions");
            document.body.classList.remove("ps-drop-ok");
        };
    }, [dragState.dragging, finishDrag, resolveDropIntent, updateAutoScroll]);

    const dragHandlers = React.useMemo(() => ({
        dragging: dragState.dragging,
        overGroupId: dragState.overGroupId,
        insertBeforeId: dragState.insertBeforeId,
        insertAfterId: dragState.insertAfterId,
        // Arm on pointerdown, but only BECOME a drag past a small threshold so
        // ordinary clicks (and Cmd/Shift multi-select) still work untouched.
        onPointerDown: (event, row) => {
            // Folders used to be undraggable because the only gesture was
            // "file into a folder" and a folder cannot go inside itself. They
            // ARE reorderable among themselves, so they may now be picked up;
            // the reorder path is the only one they can complete, because a
            // folder's container ("folders") never matches a filing target.
            if (row.isSystem) return;
            // Plan 3 (R4): a Terminated row is never dragged.
            if (isTerminatedListRow(row)) return;
            if (!row.orderable && !row.isGroup) {
                // Sub-agents: not orderable, and filing them makes no sense
                // either — their place is the shape of the run.
                if (row.depth > 0) return;
            }
            const startX = event.clientX;
            const startY = event.clientY;
            const armed = {
                row,
                startX,
                startY,
                started: false,
                ids: [],
                overGroupId: null,
                beforeSessionId: undefined,
                orderable: Boolean(row.orderable),
                container: row.orderContainer ?? null,
                isGroup: Boolean(row.isGroup),
                // The folder the row currently lives in: filing into the
                // folder it is ALREADY in is a reorder, not a move.
                ownGroupId: row.groupId || null,
                intent: "none",
                autoScrollStep: 0,
            };
            const onMove = (moveEvent) => {
                if (armed.started) return;
                if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return;
                armed.started = true;
                const current = clickEnv.current.viewState;
                const selected = Array.isArray(current.selectedIds) ? current.selectedIds : [];
                const ids = selected.includes(row.sessionId) && selected.length > 1 ? selected : [row.sessionId];
                const byId = current.sessionsById || {};
                armed.ids = ids;
                dragRef.current = armed;
                setDragState({
                    dragging: true,
                    ids,
                    titles: ids.map((id) => byId[id]?.title || String(id).slice(0, 8)).slice(0, 3),
                    overGroupId: null,
                    x: moveEvent.clientX,
                    y: moveEvent.clientY,
                });
            };
            const onUp = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
        },
    }), [dragState.dragging, dragState.overGroupId, dragState.insertBeforeId, dragState.insertAfterId]);

    const handleRowClick = React.useCallback((event, row) => {
        const { rows: currentRows, viewState: current, controller: ctl, selection: pick } = clickEnv.current;
        // Plan 3 (R4, R11): a Terminated row is a disclosure, never a session. A click or a tap on it (the desktop
        // list, the phone slide-over, the Master of Agents picker), or Enter on the focused row, opens or closes it,
        // and does nothing else: no chat loads, the picker picks nothing, the highlight stays where it is.
        if (isTerminatedListRow(row)) {
            event.preventDefault?.();
            // A modifier asks for a multi-selection or a range, which this row never joins.
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            // The saved choice decides, not the row on screen: under a search every Terminated row shows open for its
            // matches (R9), so there the click changes what the list shows once the search is cleared.
            const parentSessionId = row.virtual.parentSessionId;
            const savedOpen = ctl.getState().sessions.openTerminatedIds;
            const open = savedOpen instanceof Set && savedOpen.has(parentSessionId);
            if (!pick) {
                // The clicked row keeps the keyboard focus: taking the focus region below would otherwise move it to
                // the highlighted row.
                revealedRowKeyRef.current = revealRowKey(current.selectedTerminatedRowId || current.activeSessionId, true, current.modalOpen);
                ctl.setFocus("sessions");
            }
            ctl.dispatch({ type: open ? "sessions/terminatedClose" : "sessions/terminatedOpen", parentSessionId });
            return;
        }
        if (clickEnv.current.searchOverlay && !row.isGroup) {
            if (pick) pick.onSelect(row.sessionId);
            else {
                ctl.setFocus("sessions");
                ctl.loadSession(row.sessionId).catch(() => {});
            }
            clickEnv.current.closeSearch();
            return;
        }
        if (pick) {
            if (row.isGroup || (row.hasChildren && row.active)) ctl.dispatch({ type: row.collapsed ? "sessions/expand" : "sessions/collapse", sessionId: row.sessionId });
            if (!row.isGroup) pick.onSelect(row.sessionId);
            return;
        }
        // Cmd/Ctrl-click toggles multi-selection (any row).
        if (event.metaKey || event.ctrlKey) {
            event.preventDefault();
            selectionRangeAnchorRef.current = row.sessionId;
            if (!current.selectMode) {
                ctl.dispatch({ type: "sessions/selectMode", enabled: true });
            }
            ctl.dispatch({ type: "sessions/selectToggle", sessionId: row.sessionId });
            ctl.setFocus("sessions");
            return;
        }
        // Shift-click ranges from the last modifier-clicked row while a multi-selection is active.
        // Otherwise it retains the existing active-row behavior.
        if (event.shiftKey) {
            event.preventDefault();
            // A range holds sessions only: a Terminated row between the two ends is not one (Plan 3, R4).
            const ids = currentRows.filter((r) => !isTerminatedListRow(r)).map((r) => r.sessionId);
            const anchor = current.selectMode ? selectionRangeAnchorRef.current : null;
            const currentHighlightedId = workflowHighlightedSessionId({
                activeSessionId: current.activeSessionId,
                workflowRowId: current.workflowRowId,
                byId: current.sessionsById,
            });
            const fallbackId = current.listDeselected ? null : currentHighlightedId;
            const anchorId = anchor && ids.includes(anchor) ? anchor : fallbackId;
            const startIndex = anchorId ? ids.indexOf(anchorId) : -1;
            const endIndex = ids.indexOf(row.sessionId);
            if (startIndex >= 0 && endIndex >= 0) {
                const [from, to] = startIndex <= endIndex
                    ? [startIndex, endIndex]
                    : [endIndex, startIndex];
                const range = ids.slice(from, to + 1);
                const merged = Array.from(new Set([...(current.selectedIds || []), ...range]));
                ctl.setSessionSelection(merged, row.sessionId);
                ctl.setFocus("sessions");
                return;
            }
            if (current.listDeselected) {
                ctl.setSessionSelection([row.sessionId], row.sessionId);
                ctl.setFocus("sessions");
                return;
            }
        }
        selectionRangeAnchorRef.current = row.sessionId;
        const shouldToggleChildren = row.hasChildren && row.active;
        if (shouldToggleChildren) {
            ctl.dispatch({
                type: row.collapsed ? "sessions/expand" : "sessions/collapse",
                sessionId: row.sessionId,
            });
            ctl.setFocus("sessions");
            return;
        }
        // A normal click on a different row clears any multi-selection and
        // switches the active session.
        if (current.selectMode) {
            ctl.dispatch({ type: "sessions/selectClear" });
        }
        ctl.setFocus("sessions");
        // A plain click always re-arms the highlight. On the still-active row
        // (after an empty-space deselect) loadSession would short-circuit and
        // leave the list looking permanently deselected, so re-arm directly
        // rather than re-running selection and disturbing chat scroll memory.
        // The row the list selects: the selected Workflow row, else the active session (S4). A click that brings the
        // highlight back to it (from a Terminated row the keyboard is on, or after a deselect) also opens the Terminated
        // rows that hold it (Plan 3, R7 a).
        const listRowId = workflowHighlightedSessionId(ctl.getState().sessions);
        if (row.chatOwner) {
            // Workflow Simplified (S4): the session whose session is on screen while one of its Workflow rows is selected.
            // Clicking it selects the session itself: the Workflow row's highlight goes, the session stays, and the right
            // block stays as the person left it (owner feedback 2026-11-06, "can't select the parent session").
            // Plan 3 (R11): the chat's row is marked so too while the keyboard is on a Terminated row; when it is the row
            // the list selects, the click brings the highlight back to it.
            if (row.sessionId === listRowId) ctl.dispatch({ type: "sessions/listReselect" });
            else ctl.loadSession(row.sessionId).catch(() => {});
        } else if (row.sessionId === listRowId) {
            ctl.dispatch({ type: "sessions/listReselect" });
        } else if (!row.active) {
            ctl.loadSession(row.sessionId).catch(() => {});
        }
    }, []);

    // The phone slide-over shows sub-agents through a chevron on the row: a
    // tap on the row itself picks the session and closes the list.
    const toggleRowChildren = React.useCallback((row) => {
        controller.dispatch({ type: row.collapsed ? "sessions/expand" : "sessions/collapse", sessionId: row.sessionId });
    }, [controller]);

    const setSessionButtonRef = React.useCallback((sessionId, node) => {
        if (!sessionId) return;
        if (node) {
            sessionButtonRefs.current.set(sessionId, node);
        } else {
            sessionButtonRefs.current.delete(sessionId);
        }
    }, []);

    // Which (session, focus, modal) combination has already been pulled into
    // view. Anything else re-arms the reveal; a bare list refresh does not.
    const revealedRowKeyRef = React.useRef(null);
    // The row that takes the focus: a Terminated row the keyboard moved onto (Plan 3, R11), so Enter opens it; else
    // the active session's row.
    const listHighlightRowId = viewState.selectedTerminatedRowId || viewState.activeSessionId;
    const activeRowRevealKey = revealRowKey(listHighlightRowId, viewState.focused, viewState.modalOpen);

    // Whether a ui.modal was open when the reveal last ran, to see one close.
    const modalWasOpenRef = React.useRef(false);
    React.useEffect(() => {
        const modalClosed = modalWasOpenRef.current && !viewState.modalOpen;
        modalWasOpenRef.current = viewState.modalOpen;
        if (viewState.modalOpen || !viewState.focused || !viewState.activeSessionId) {
            // Disarm, so returning from a modal (or refocusing the pane) counts
            // as a fresh arming. Without this the ref still holds the key from
            // before the modal opened, the comparison below matches, and the
            // row is never brought back into view on the way out.
            revealedRowKeyRef.current = null;
            return;
        }
        const activeButton = sessionButtonRefs.current.get(listHighlightRowId);
        // The row is not rendered yet. On a page reload the active session id
        // is restored from the profile BEFORE the listing arrives, so the first
        // run lands here — leaving the key un-consumed is what lets the reveal
        // retry once `sessionsFlat` brings the row in.
        if (!activeButton) return;

        // Everything below runs ONCE per arming. This effect is woken by every
        // list refresh (~4×/sec while a session streams), and moving DOM focus
        // on each of those was actively dangerous: the Manage and Copy-link
        // dialogs are local React state rather than `ui.modal`, so
        // `viewState.modalOpen` is false while they are open — focus was ripped
        // out of their text inputs mid-keystroke, and because the global
        // shortcut handler decides "am I editable?" from the event target, the
        // rest of what the user typed ran as commands (d = complete,
        // D = delete). Scrolling on every refresh has a milder failure but the
        // same shape. Selection must never alter the list's scroll position;
        // only the user's own scroll gestures move it.
        if (revealedRowKeyRef.current === activeRowRevealKey) return;
        revealedRowKeyRef.current = activeRowRevealKey;

        // Never take focus off something the user is typing into. Belt and
        // braces on top of the arming guard, for any future caller of this
        // effect that fires while a local dialog is up.
        const focused = document.activeElement;
        const isTypingTarget = Boolean(focused && (
            focused.tagName === "INPUT"
            || focused.tagName === "TEXTAREA"
            || focused.tagName === "SELECT"
            || focused.isContentEditable
        ));
        // Nor from the control a closing dialog has just given it back to (ModalDialog, the confirm box): the dialog
        // returns focus to what opened it just before this runs. A list modal leaves focus on the page, and the row
        // takes it as before.
        if (viewState.focused && focused !== activeButton && !isTypingTarget && !focusGivenBack(modalClosed)) {
            activeButton.focus({ preventScroll: true });
        }
    }, [activeRowRevealKey, listHighlightRowId, viewState.activeSessionId, viewState.focused, viewState.modalOpen, viewState.sessionsFlat]);

    const panelActions = React.createElement(React.Fragment, null,
        !actionsOnly && isBulkSelection
            ? React.createElement("span", {
                className: "ps-mini-button-label",
                style: { padding: "0 6px", fontSize: "12px", opacity: 0.85 },
                title: "Multiple sessions selected. Move to group or cancel selected sessions; click Clear to exit.",
            }, `${selectedCount} selected`)
            : null,
        !actionsOnly && (isBulkSelection
            ? React.createElement(IconButton, {
                className: "ps-mini-button",
                icon: "✕",
                label: "Clear multi-selection",
                onClick: () => controller.handleCommand(UI_COMMANDS.CLEAR_SESSION_SELECTION).catch(() => {}),
            })
            : React.createElement(IconButton, {
                className: "ps-mini-button ps-pin-icon",
                icon: React.createElement(PinGlyph),
                onClick: () => controller.handleCommand(UI_COMMANDS.PIN_SESSION).catch(() => {}),
                disabled: !canPinActiveSession,
                active: isActivePinned,
                label: canPinActiveSession
                    ? (isActivePinned ? "Unpin this session" : "Pin this session to the top of the list")
                    : "Only top-level non-system sessions can be pinned",
            })),
        !actionsOnly && React.createElement(IconButton, {
            className: "ps-mini-button",
            icon: groupableIds.length > 1
                ? React.createElement("span", { className: "ps-icon-badge" },
                    React.createElement(FolderGlyph),
                    React.createElement("span", { className: "ps-icon-badge__count" }, String(groupableIds.length)))
                : React.createElement(FolderGlyph),
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_MOVE_TO_GROUP).catch(() => {}),
            label: groupableIds.length > 1
                ? `Move ${groupableIds.length} selected sessions to a group`
                : groupableIds.length === 1
                    ? "Move this session to a group"
                    : "New group",
        }),
        React.createElement(IconButton, {
            className: "ps-mini-button",
            icon: React.createElement(ManageGlyph),
            onClick: () => {
                // Folders reuse this control rather than dead-ending on it:
                // it is where people look for "change this thing's name", and
                // it is where this one was reported from.
                if (activeSession?.isGroup) {
                    controller.handleCommand(UI_COMMANDS.OPEN_RENAME_SESSION).catch(() => {});
                    return;
                }
                setManageOpen(true);
            },
            disabled: (!canModifyActiveSession && !canRenameActiveGroup) || isBulkSelection,
            // A disabled control has to say WHY. This label used to describe
            // the ENABLED behaviour in every disabled case except bulk
            // selection, so on a system session the tooltip promised "rename,
            // switch model, and sharing" while the click did nothing — which
            // reads as a broken dialog rather than an unavailable action.
            label: isBulkSelection
                ? "Disabled while multiple sessions are selected"
                : activeSession?.isSystem
                    ? "System sessions are managed by administrators"
                    : activeSession?.isGroup
                        ? "Rename folder"
                        : !canModifyActiveSession
                            ? "Only this session's owner or an admin can manage it"
                            : actionsOnly ? "Manage session — rename and switch model" : "Manage session — rename, switch model, and sharing",
        }),
        !actionsOnly && React.createElement(IconButton, {
            className: "ps-mini-button",
            icon: React.createElement(LinkGlyph),
            onClick: () => {
                const sid = activeSession?.sessionId;
                if (!sid) return;
                const url = buildSessionLinkUrl(sid);
                if (!url) return;
                copySessionLinkText(url);
                setLinkModal({ url, warn: false });
                resolveSessionLinkWarn(controller, sid).then((warn) => {
                    setLinkModal((cur) => (cur && cur.url === url ? { ...cur, warn } : cur));
                }).catch(() => {});
            },
            disabled: !activeSession || activeSession.isGroup || isBulkSelection,
            label: "Copy link — copy a direct link to this session",
        }),
        React.createElement(IconButton, {
            className: "ps-mini-button",
            icon: React.createElement(activeSession?.isSystem ? RestartGlyph : TerminateGlyph),
            onClick: () => controller.handleCommand(activeSession?.isGroup ? UI_COMMANDS.DELETE_SESSION : UI_COMMANDS.OPEN_TERMINATE_PICKER).catch(() => {}),
            disabled: !canTerminate,
            label: isBulkSelection
                ? `Terminate ${selectedCount} selected sessions (Mark Completed, Cancel, or Delete)`
                : activeSession?.isGroup
                    ? (activeGroupCanDelete ? "Delete this empty group" : "This group cannot be deleted yet")
                    : activeSession?.isSystem
                        ? "Restart this system session (complete, terminate, or hard delete)"
                        : activeSession?.sessionKind === "workflow"
                            ? "Terminate — stop, cancel or delete this Workflow"
                            : "Terminate — mark completed, cancel, or delete this session",
        }),
        actions);

    // The drag ghost: a single card for one session, a stacked "collection"
    // for a multi-selection, plus what it will do when released.
    const dragGhost = dragState.dragging
        ? React.createElement("div", {
            className: "ps-drag-ghost",
            style: { left: `${dragState.x}px`, top: `${dragState.y}px` },
        },
            React.createElement("div", { className: `ps-drag-ghost__stack${dragState.ids.length > 1 ? " is-collection" : ""}` },
                dragState.ids.length > 1
                    ? React.createElement("span", { className: "ps-drag-ghost__count" }, String(dragState.ids.length))
                    : null,
                React.createElement("span", { className: "ps-drag-ghost__title" },
                    dragState.ids.length > 1
                        ? `${dragState.ids.length} sessions`
                        : (dragState.titles[0] || "session"))),
            React.createElement("div", { className: "ps-drag-ghost__hint" },
                // Read the resolved INTENT, not just the folder under the
                // pointer. Folders always resolve to reorder with a null
                // overGroupId, so the old test labelled every folder drag
                // "Release to remove from folder" — a folder is in no folder.
                dragState.intent === "file" ? "Release to file here"
                    : dragState.intent === "unfile" ? "Release to remove from folder"
                    : dragState.intent === "reorder" ? "Release to move here"
                    : "Release to cancel"))
        : null;

    const sessionPanel = actionsOnly ? (actionsHost ? createPortal(React.createElement("div", { className: "ps-moa-control-actions", onClick: onAction }, panelActions), actionsHost) : null) : React.createElement(Panel, {
        title: [{ text: searchOverlay ? "Find a session" : "Sessions", color: "yellow", bold: true }],
        color: "yellow",
        focused: viewState.focused,
        theme,
        actions: searchOverlay ? React.createElement(IconButton, { label: "Close session search", icon: "×", onClick: closeSearch }) : selection ? React.createElement(React.Fragment, null,
            selection.onCreate ? React.createElement(IconButton, {
                className: "ps-mini-button", icon: React.createElement(PlusGlyph),
                label: "Create New Session", onClick: selection.onCreate,
            }) : null, actions) : panelActions,
        className: combinedPanelClassName,
    },
    React.createElement("div", {
        ref: sessionListRef,
        onKeyDown: selection ? event => {
            if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
            const buttons = [...sessionListRef.current.querySelectorAll(".ps-session-list-button")];
            const current = buttons.indexOf(event.target.closest(".ps-session-list-button"));
            const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, current + (event.key === "ArrowUp" ? -1 : 1)));
            const button = buttons[next]; if (!button) return;
            event.preventDefault(); event.stopPropagation();
            // A Terminated row takes the focus (Enter opens it) but is never picked: it is not a session (Plan 3, R4).
            if (button.dataset.sessionId && button.dataset.terminatedRow !== "1") selection.onSelect(button.dataset.sessionId);
            button.focus();
        } : undefined,
        className: `ps-action-list ps-session-list${dragState.dragging ? " is-dragging" : ""}`,
        // Clicking empty space below the rows clears the list selection while
        // the other panes keep showing the session. With nothing selected the
        // folder button offers a new, empty group.
        onClick: (event) => {
            // Empty space only: a click that lands on a row bubbles here too.
            const onRow = event.target instanceof Element && event.target.closest(".ps-session-list-button");
            if (onRow) return;
            if (selection) selection.onSelect(null);
            else controller.dispatch({ type: "sessions/listDeselect" });
        },
    },

        rows.length === 0
            ? React.createElement("div", { className: "ps-empty-state" }, viewState.filterQuery
                ? `No sessions matched "${viewState.filterQuery}".`
                : "No sessions yet.")
            : (rowNodes => !selection
                // Long rows pan sideways in a track of their own nested in the
                // vertical list: two native scrollers, one axis each; the
                // browser gives each swipe to one of them, so none drifts
                // diagonally (Plan 4, F3). On a phone, and on the
                // desktop, whose rows show their names in full (Plan 4). Not in
                // a picker: rows sized to their content make every keystroke of
                // the picker's search lay out every row (2.3 s against 0.3 s
                // for 1,500 sessions), and the picker's footer already shows
                // the selected session's full title.
                ? React.createElement("div", { className: "ps-session-list-track" },
                    React.createElement("div", { className: "ps-session-list-track-rows" }, rowNodes))
                : rowNodes)(rows.map((row) => React.createElement(SessionListRow, {
                key: row.sessionId,
                row,
                theme,
                structuredRows,
                mobile: isMobilePane,
                onRowClick: handleRowClick,
                onToggleChildren: rowDisclosure ? toggleRowChildren : null,
                setRef: setSessionButtonRef,
                // Drag-to-folder is a fine-pointer gesture: arming it on
                // touch hijacks the finger that should be scrolling the list.
                drag: selection || touchInput || viewState.sortMode !== "saved" ? null : dragHandlers,
            })))),
    React.createElement("div", {
        className: "ps-session-find-controls",
        onPointerDown: (event) => {
            // Keep the search keyboard open while tapping sort, refresh, or clear.
            // Safari otherwise blurs the field without focusing the button.
            if (compactSearch && event.button === 0 && event.target.closest?.("button")
                && event.currentTarget.contains(document.activeElement)
                && document.activeElement?.matches("input")) event.preventDefault();
        },
    },
        React.createElement("div", { className: "ps-session-sort-controls" },
            React.createElement("div", { className: "ps-session-sort-modes", role: "group", "aria-label": "Session sort order" },
                ...[["used", "Recently used", "M12 8v4l3 2", true], ["updated", "Recently updated", "M3 12h4l3-7 4 14 3-7h4"], ["saved", "Saved order", "M6 3h12v18l-6-4-6 4Z"]].map(([mode, label, path, clock]) => React.createElement(IconButton, {
                    key: mode, label, className: "ps-session-sort-button", active: (viewState.sortMode || "saved") === mode, pressed: (viewState.sortMode || "saved") === mode,
                    icon: React.createElement("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, clock ? React.createElement("circle", { cx: 12, cy: 12, r: 9 }) : null, React.createElement("path", { d: path })),
                    onClick: () => controller.dispatch({ type: "sessions/sortMode", mode }),
                }))),
            React.createElement(IconButton, {
                label: "Refresh session order", className: "ps-session-sort-refresh",
                icon: React.createElement("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, React.createElement("path", { d: "M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 7v5" })),
                onClick: async () => {
                    try { await controller.refreshSessions(); controller.dispatch({ type: "sessions/refreshSort" }); }
                    catch { controller.dispatch({ type: "ui/status", text: "Could not refresh sessions. Try again." }); }
                },
            })),
        React.createElement(SessionSearchControl, {
            query: viewState.filterQuery,
            onQuery: setSearchQuery,
            matchCount: searchMatchCount,
            mobile: compactSearch,
            expanded: searchOverlay,
            onOpen: () => setSearchOpen(true),
            onClose: closeSearch,
            triggerRef: searchTriggerRef,
            listRef: sessionListRef,
        })),
    !searchOverlay && (showDetailBox === null ? !isMobilePane : showDetailBox)
        ? React.createElement(SessionDetailBox, {
            session: activeSession,
            childCount: activeRow?.childCount || 0,
            // Why it is stopped, and a way through to the surface that can
            // change it. The row already carries the joined pause record.
            pause: activeRow?.pause || null,
            controller,
            collapsed: detailCollapsed,
            onToggle: () => controller.dispatch({
                type: "ui/sessionDetailCollapsed",
                collapsed: !detailCollapsed,
            }),
        })
        : null);

    return React.createElement(React.Fragment, null,
    dragGhost,
    !searchOverlay ? sessionPanel : null,
    React.createElement("dialog", {
        ref: searchDialogRef,
        className: "ps-session-search-overlay",
        "aria-label": "Find a session",
        onCancel: event => { event.preventDefault(); closeSearch(); },
        onKeyDownCapture: event => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeSearch(); }
        },
        onClick: event => { if (event.target === event.currentTarget) closeSearch(); },
    }, searchOverlay ? sessionPanel : null),
    (manageOpen && activeSession && !activeSession.isGroup)
        ? React.createElement(SessionModifyModal, {
            key: activeSession.sessionId,
            controller,
            sessionId: activeSession.sessionId,
            // The same editable part and fixed agent-name prefix as the rename
            // box: seeding the stored title made Save prefix the agent twice.
            initialTitle: getRenameSessionEditableTitle(activeSession, controller.cachedAgentTitles?.(activeSession.agentId) || []),
            titlePrefix: getRenameSessionPrefix(activeSession, controller.cachedAgentTitles?.(activeSession.agentId) || []),
            allowSharing: !actionsOnly,
            // The server's sharing decision for this session: anything but allowed disables the widening controls.
            sharingState: sessionSharingState(activeSession),
            currentModel: activeSession.model || "",
            currentReasoningEffort: activeSession.reasoningEffort || "",
            principal: viewState.auth?.principal || null,
            onClose: () => setManageOpen(false),
            onSwitchModel: requestSwitchModel,
            onChanged: () => {},
        })
        : null,
    linkModal
        ? React.createElement(SessionLinkModal, {
            url: linkModal.url,
            warn: linkModal.warn,
            onCopyAgain: () => {
                copySessionLinkText(linkModal.url);
                controller.dispatch({ type: "ui/status", text: SESSION_LINK_COPIED_STATUS });
            },
            onClose: () => setLinkModal(null),
        })
        : null);
}

// Mount .ps-share-overlay dialogs on document.body so pane stacking contexts
// (.ps-mobile-session-slideover z-index: 31, .ps-chat-focus-overlay z-index: 6)
// and ancestor overflow:hidden clips (.ps-workspace / .ps-mobile-workspace,
// WebKit bug 160953) cannot trap or crop viewport dialogs.
function portalShareOverlay(overlay) {
    return typeof document !== "undefined" && document.body
        ? createPortal(overlay, document.body)
        : overlay;
}

// Compact confirmation dialog for the Copy link button: shows the copied URL
// (selectable), confirms the copy, and warns when the link points at a private
// session no one else can open yet.
function SessionLinkModal({ url, warn, onCopyAgain, onClose }) {
    const [copied, setCopied] = React.useState("");
    const multi = buildPortalLinks(url, portalLinkOrigins).length > 1;
    const copy = React.useCallback((key, text) => {
        // onCopyAgain owns the single-origin clipboard write (and its status
        // line); the per-origin buttons write their own one URL.
        if (key === "session" && !multi) { onCopyAgain?.(); }
        else if (navigator?.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => {});
        setCopied(key);
        window.setTimeout(() => setCopied(""), 1500);
    }, [multi, onCopyAgain]);
    const stop = (e) => e.stopPropagation();
    const overlay = React.createElement("div", { className: "ps-share-overlay", onClick: onClose },
        React.createElement("div", { className: "ps-link-modal", onClick: stop },
            React.createElement("div", { className: "ps-share-modal-head" },
                React.createElement("span", null, multi ? "Session links copied" : "Link copied"),
                React.createElement("button", { className: "ps-modal-close", onClick: onClose, "aria-label": "Close", title: "Close" }, "✕")),
            React.createElement("div", { className: "ps-link-modal-body" },
            React.createElement("div", { className: "ps-share-section-sub" },
                multi
                    ? "All entry-point links were copied. Copy just the one your recipient's network can reach, or take both."
                    : "Copied to your clipboard — anyone with access can open the session from this link."),
            React.createElement(MultiOriginLinkRows, { url, keyPrefix: "session", copied, onCopy: copy }),
            warn
                ? React.createElement("div", { className: "ps-link-warn" }, SESSION_LINK_PRIVATE_WARNING)
                : null)));
    return portalShareOverlay(overlay);
}

const VISIBILITY_META = {
    private: { glyph: "🔒", label: "Private" },
    shared_read: { glyph: "👁", label: "Shared · read" },
    shared_write: { glyph: "✎", label: "Shared · write" },
};

// Shared wrapper for the line-art icon family. Same props PinGlyph shipped
// inline, so every glyph inherits .ps-share-glyph sizing and currentColor.
function Glyph({ children }) {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    }, children);
}

// The "manage" glyph for the Manage session button. A wrench, not sliders:
// sliders are the second most common FILTER icon in the wild, so they collided
// with the funnel on the header toolbar. A wrench reads as "configure this one
// session" and stays distinct from the cog, which opens the admin console.
function ManageGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" }));
}

// Filter — the funnel. Plain, with no "a filter is applied" dot or active
// state: there is no cheap way to tell a narrowed list from the default one.
// The owner filter starts at `all: false` for every signed-in user (see
// defaultOwnerFilterForPrincipal), so any "is it filtered" test built on it
// reads true from the moment the app loads and the button looks stuck on.
function FunnelGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M21 4H3l7.2 8.5V19l3.6 2v-8.5L21 4z" }));
}

function SearchGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("circle", { cx: "11", cy: "11", r: "7" }),
    React.createElement("path", { d: "m20 20-4-4" }));
}

// Summary — a written summary. Was "≣", the same codepoint the Logs tab used.

// Back to the transcript. Replaces the 💬 emoji, which iOS force-renders in
// colour against an otherwise monochrome row (see the note on the tab table).

/** A right-pointing chevron; rotated by CSS when its row is open. */
function ChevronGlyph() {
    return React.createElement("svg", { viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": "true" },
        React.createElement("path", { d: "M6 3.5 10.5 8 6 12.5", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" }));
}

/** Three bars: the phone's session list, which slides over the chat. */
function SessionListGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("line", { x1: "4", y1: "6", x2: "20", y2: "6" }),
    React.createElement("line", { x1: "4", y1: "12", x2: "20", y2: "12" }),
    React.createElement("line", { x1: "4", y1: "18", x2: "20", y2: "18" }));
}

function PlusGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("line", { x1: "12", y1: "5", x2: "12", y2: "19" }),
    React.createElement("line", { x1: "5", y1: "12", x2: "19", y2: "12" }));
}

function TrashGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M3 6h18" }),
    React.createElement("path", { d: "M8 6V4h8v2" }),
    React.createElement("path", { d: "M19 6l-1 15H6L5 6" }),
    React.createElement("path", { d: "M10 11v5" }),
    React.createElement("path", { d: "M14 11v5" }));
}

// Theme picker. Deliberately a contrast disc rather than a sun/moon: the picker
// offers DOOM, WinAMP, win95 and friends, not a light/dark binary.
function ContrastGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("circle", { cx: "12", cy: "12", r: "9" }),
    React.createElement("path", { d: "M12 3a9 9 0 0 1 0 18z", fill: "currentColor" }));
}

function ExpandGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M8 3H5a2 2 0 0 0-2 2v3" }),
    React.createElement("path", { d: "M16 3h3a2 2 0 0 1 2 2v3" }),
    React.createElement("path", { d: "M21 16v3a2 2 0 0 1-2 2h-3" }),
    React.createElement("path", { d: "M3 16v3a2 2 0 0 0 2 2h3" }));
}

function CollapseGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M8 3v3a2 2 0 0 1-2 2H3" }),
    React.createElement("path", { d: "M21 8h-3a2 2 0 0 1-2-2V3" }),
    React.createElement("path", { d: "M16 21v-3a2 2 0 0 1 2-2h3" }),
    React.createElement("path", { d: "M3 16h3a2 2 0 0 1 2 2v3" }));
}

export function CogGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("circle", { cx: "12", cy: "12", r: "3" }),
    React.createElement("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }));
}

// Providers & Budgets. A coin, not a chart or a gauge: the surface is about
// what a turn COSTS and who is paying, and a chart glyph would collide with
// the inspector's stats mark.
function CoinGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("circle", { cx: "12", cy: "12", r: "9" }),
    React.createElement("path", { d: "M14.5 9.2a2.6 2.6 0 0 0-2.5-1.6c-1.5 0-2.6.8-2.6 2s1 1.7 2.6 2 2.6.8 2.6 2-1.1 2-2.6 2a2.6 2.6 0 0 1-2.5-1.6" }),
    React.createElement("path", { d: "M12 6v1.6" }),
    React.createElement("path", { d: "M12 16.4V18" }));
}

// Restart a system session. Was "↻" — the one text codepoint in an otherwise
// all-SVG row, so it rendered a weight lighter and sat a pixel high.
function RestartGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
    React.createElement("path", { d: "M21 3v5h-5" }));
}

function UploadGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M12 16V4" }),
    React.createElement("path", { d: "M7.5 8.5L12 4l4.5 4.5" }),
    React.createElement("path", { d: "M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" }));
}

function DownloadGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M12 4v12" }),
    React.createElement("path", { d: "M7.5 11.5L12 16l4.5-4.5" }),
    React.createElement("path", { d: "M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" }));
}

// ── Inspector tab glyphs ────────────────────────────────────────────────────

// Two lifelines with a call and a return — an actual sequence diagram, rather
// than the "⇶" stack of arrows, which only said "forward". The lifelines sit at
// x4.5/x19.5 (a 15-unit gap): at the original 10 the arrowheads all but touched
// them and the glyph read as one dense block at 18px.
function SequenceGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("line", { x1: "4.5", y1: "3", x2: "4.5", y2: "21" }),
    React.createElement("line", { x1: "19.5", y1: "3", x2: "19.5", y2: "21" }),
    React.createElement("path", { d: "M4.5 8.5h13" }),
    React.createElement("path", { d: "M15 6l2.5 2.5-2.5 2.5" }),
    React.createElement("path", { d: "M19.5 15.5h-13" }),
    React.createElement("path", { d: "M9 13l-2.5 2.5 2.5 2.5" }));
}

// A side panel with its list rail — fronts the mobile "Sessions" toggle, which
// opens exactly that. Paired with CollapseGlyph for "Exit focus" so the two
// rail buttons match the icon vocabulary of the main toolbar.
function SidebarGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M3 5.5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }),
    React.createElement("path", { d: "M9.5 3.5v17" }));
}

// The phone's view modes live in the top bar, not a bottom nav; each reads at
// icon size without a label.
// The Main pane, whatever layout it is in: a frame with a list rail and a
// conversation beside it. Constant across the three-way cycle.
// A tiled command surface: one tall pane beside two stacked panes.
function MoaGlyph() {
    return React.createElement(Glyph, null,
        React.createElement("rect", { x: 3, y: 4, width: 7, height: 16, rx: 1 }),
        React.createElement("rect", { x: 13, y: 4, width: 8, height: 6.5, rx: 1 }),
        React.createElement("rect", { x: 13, y: 13.5, width: 8, height: 6.5, rx: 1 }));
}
function MainLayoutGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }),
    React.createElement("line", { x1: "9.5", y1: "4", x2: "9.5", y2: "20" }),
    React.createElement("line", { x1: "12.5", y1: "9", x2: "18", y2: "9" }),
    React.createElement("line", { x1: "12.5", y1: "13", x2: "18", y2: "13" }));
}

// Inspector takes the pulse — the trace/sequence view is its default face.
function InspectorPaneGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M3 12h4l2.5-6 4 12 2.5-6H21" }));
}

// Activity reads a log: a page with lines on it.
function ActivityPaneGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M6 3h8l4 4v14H6z" }),
    React.createElement("path", { d: "M14 3v4h4" }),
    React.createElement("line", { x1: "9", y1: "12", x2: "15", y2: "12" }),
    React.createElement("line", { x1: "9", y1: "16", x2: "15", y2: "16" }));
}

// Logs are console output; a prompt chevron says that and nothing else.
function LogsGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M4 17l6-6-6-6" }),
    React.createElement("line", { x1: "12", y1: "19", x2: "20", y2: "19" }));
}

// Three connected nodes. A bare "⬡" was a shape, not a map.
function NodeMapGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("circle", { cx: "6", cy: "6", r: "2.6" }),
    React.createElement("circle", { cx: "18", cy: "6", r: "2.6" }),
    React.createElement("circle", { cx: "12", cy: "18", r: "2.6" }),
    React.createElement("line", { x1: "8.6", y1: "6", x2: "15.4", y2: "6" }),
    React.createElement("line", { x1: "7.4", y1: "8.3", x2: "10.6", y2: "15.7" }),
    React.createElement("line", { x1: "16.6", y1: "8.3", x2: "13.4", y2: "15.7" }));
}

// The Duroxide brand mark reduced to the 24 grid: hexagon ring, gear, and the
// sweep arrow breaking out at the lower right. FILLS, not strokes — a 2px
// stroked gear at r=3 is unreadable by the time the row renders it at 18px.
// Monochrome currentColor, so it inherits every theme including win95 and DOOM.
const DUROXIDE_HEX = "M12 2.3 20.4 7.15v9.7L12 21.7 3.6 16.85V7.15Z";
const DUROXIDE_GEAR = "M15.2 10.1A4.2 4.2 0 0 1 15.2 11.9L14.23 11.69A3.2 3.2 0 0 1 13.8 12.73L14.64 13.26A4.2 4.2 0 0 1 13.36 14.54L12.83 13.7A3.2 3.2 0 0 1 11.79 14.13L12 15.1A4.2 4.2 0 0 1 10.2 15.1L10.41 14.13A3.2 3.2 0 0 1 9.37 13.7L8.84 14.54A4.2 4.2 0 0 1 7.56 13.26L8.4 12.73A3.2 3.2 0 0 1 7.97 11.69L7 11.9A4.2 4.2 0 0 1 7 10.1L7.97 10.31A3.2 3.2 0 0 1 8.4 9.27L7.56 8.74A4.2 4.2 0 0 1 8.84 7.46L9.37 8.3A3.2 3.2 0 0 1 10.41 7.87L10.2 6.9A4.2 4.2 0 0 1 12 6.9L11.79 7.87A3.2 3.2 0 0 1 12.83 8.3L13.36 7.46A4.2 4.2 0 0 1 14.64 8.74L13.8 9.27A3.2 3.2 0 0 1 14.23 10.31ZM12.8 11A1.7 1.7 0 0 0 9.4 11A1.7 1.7 0 0 0 12.8 11Z";
const DUROXIDE_ARROW = "M7.23 15.01A5.7 5.7 0 0 1 17.76 14.55L19.11 15.04L15.1 16.57L14.71 13.44L16.06 13.93A3.9 3.9 0 0 0 8.87 14.25Z";
function DuroxideGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", "aria-hidden": "true",
    },
    React.createElement("path", { d: DUROXIDE_HEX, strokeWidth: "1.9", strokeLinejoin: "round" }),
    React.createElement("path", { d: DUROXIDE_GEAR, fill: "currentColor", stroke: "none", fillRule: "evenodd" }),
    React.createElement("path", { d: DUROXIDE_ARROW, fill: "currentColor", stroke: "none" }));
}

// Two overlapping PAGES — the front one folded — so the tab reads as "several
// artifacts". The old "⧉" is the stacked-squares glyph every other app means
// "duplicate" by, which made a destination look like an action.
function FilesGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("path", { d: "M9 2.8h4.2L17 6.6v8.6a1.8 1.8 0 0 1-1.8 1.8H15" }),
    React.createElement("path", { d: "M4.5 9.4a1.8 1.8 0 0 1 1.8-1.8h4.2l3.8 3.8v8a1.8 1.8 0 0 1-1.8 1.8H6.3a1.8 1.8 0 0 1-1.8-1.8z" }),
    React.createElement("path", { d: "M10.5 7.6v3.8h3.8" }));
}

// Solid bars on a baseline. Three things made the first attempt at this read as
// a cell-signal meter instead: monotonically ascending heights, round caps, and
// nothing anchoring the bars. So these are solid square-shouldered rects with
// the middle bar tallest, sitting on a rule.
function StatsGlyph() {
    return React.createElement(Glyph, null,
    React.createElement("rect", { x: "4.2", y: "12", width: "3.6", height: "8", rx: "0.6", fill: "currentColor", stroke: "none" }),
    React.createElement("rect", { x: "10.2", y: "6.5", width: "3.6", height: "13.5", rx: "0.6", fill: "currentColor", stroke: "none" }),
    React.createElement("rect", { x: "16.2", y: "9.5", width: "3.6", height: "10.5", rx: "0.6", fill: "currentColor", stroke: "none" }),
    React.createElement("path", { d: "M3 21h18" }));
}

// The standard "link" glyph (two chain segments). Used for the Copy link button.
function LinkGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }),
    React.createElement("path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }));
}

// Terminate — a trash can. The terminal dispositions live behind it
// (complete / cancel / delete); regenerate moved to Manage session.
function TerminateGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M3 6h18" }),
    React.createElement("path", { d: "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" }),
    React.createElement("path", { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" }),
    React.createElement("line", { x1: "10", y1: "11", x2: "10", y2: "17" }),
    React.createElement("line", { x1: "14", y1: "11", x2: "14", y2: "17" }));
}

// A folder — session groups ARE folders; say so.
function FolderGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" }));
}

// An actual push-pin (head, shaft, point) — pinned sessions sort to the top.
function PinGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M9 3h6" }),
    React.createElement("path", { d: "M10 3v6l-3 3v2h10v-2l-3-3V3" }),
    React.createElement("line", { x1: "12", y1: "14", x2: "12", y2: "21" }));
}

// The "lifecycle" glyph (two curved arrows forming a cycle). Fronts the session
// Lifecycle menu — Regenerate (rebirth) plus the terminal dispositions.
function LifecycleGlyph() {
    return React.createElement("svg", {
        className: "ps-share-glyph", viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }),
    React.createElement("path", { d: "M3 3v5h5" }),
    React.createElement("path", { d: "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" }),
    React.createElement("path", { d: "M21 21v-5h-5" }));
}

/**
 * Fetch the caller's effective access to the active session (security model).
 * Returns { access, loading, reload }. access is the getSessionAccess payload
 * ({ visibility, relation, canWrite, canManage, owner, isSystem, enforced }),
 * or null while loading / on error / when the transport lacks the method
 * (older deployments — treated as full access so the UI never over-restricts
 * a deployment that isn't enforcing).
 */
function useActiveSessionAccess(controller, activeSessionId, isGroup) {
    // `sessionId`: the session the answer (or the failure) is for, so a session never shows another one's access.
    const [state, setState] = React.useState({ access: null, loading: false, failed: false, sessionId: null });
    const reload = React.useCallback(() => {
        if (!activeSessionId || isGroup || typeof controller.transport.getSessionAccess !== "function") {
            setState({ access: null, loading: false, failed: false, sessionId: null });
            return;
        }
        let cancelled = false;
        const sessionId = activeSessionId;
        // A retry after a failed read waits again ("checking"); a reload of an answered session keeps its answer meanwhile.
        setState((s) => ({ ...s, loading: true, ...(s.sessionId === sessionId && s.failed ? { failed: false, sessionId: null } : {}) }));
        controller.transport.getSessionAccess(sessionId)
            .then((access) => {
                // A refusal of people's input (a workflow agent state's subtree) is kept on the controller for this
                // session, so its prompt, answer and steer paths refuse it too, whichever surface reads access here.
                controller.recordWorkflowInputAccess?.(sessionId, access);
                if (!cancelled) setState({ access, loading: false, failed: false, sessionId });
            })
            .catch(() => { if (!cancelled) setState({ access: null, loading: false, failed: true, sessionId }); });
        return () => { cancelled = true; };
    }, [controller, activeSessionId, isGroup]);
    // Deferred for the same reason the session fetch is: this fires on every
    // activeSessionId change, and scrolling the list changes that per keypress.
    // Without the settle, moving through a list of sessions issued one access
    // round trip per row. `reload` stays immediate for callers that ask for it
    // explicitly (after a sharing change).
    React.useEffect(() => {
        let cancelInFlight;
        const timer = setTimeout(() => { cancelInFlight = reload(); }, SESSION_ACCESS_SETTLE_MS);
        return () => {
            clearTimeout(timer);
            if (typeof cancelInFlight === "function") cancelInFlight();
        };
    }, [reload]);
    // Only the answer for the session shown counts: `answered` is false until it arrives (or its read failed).
    const answered = Boolean(activeSessionId) && state.sessionId === activeSessionId;
    return { access: answered ? state.access : null, loading: state.loading, failed: answered && state.failed, answered, reload };
}

// Combined "Share & settings" modal opened from the session list toolbar:
// rename, copy link, plus (for the owner/admin) sharing — visibility +
// per-person grants. Fetches its own access snapshot so callers only pass the
// session id + current title.
/** The server's reason a session cannot be shared, inline and referenced by the disabled controls (never tooltip-only). */
function SharingPolicyNote({ id, reason }) {
    return React.createElement("p", { id, role: "note", className: "ps-share-policy-note" }, reason);
}

function SessionModifyModal({ controller, sessionId, initialTitle, titlePrefix = null, currentModel, currentReasoningEffort, principal, onClose, onSwitchModel, onChanged, allowSharing = true,
    sharingState = { state: "allowed", reason: null }, initialTab = "general", initialAccess = null, initialShares = null }) {
    // A session whose identity's policy refuses sharing (or whose decision is unknown) keeps the Access tab for cleanup:
    // narrowing to private and removing grants stay open; widening controls are disabled with the server's reason inline.
    const sharingBlocked = sharingState?.state !== "allowed";
    const sharingNoteId = `ps-share-policy-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "")}`;
    // Each disabled control shows the server's reason on hover (title) and names the visible reason text beside the
    // controls (aria-describedby). Wrappers carry the title too: a disabled input shows no tooltip in every browser.
    const blockedAttrs = sharingBlocked ? { disabled: true, "aria-describedby": sharingNoteId, title: sharingState.reason } : {};
    const blockedTitle = sharingBlocked ? { title: sharingState.reason } : {};
    // An identity that shares to read only: the write choices are off, with the server's reason.
    const writeReason = sharingBlocked ? null : sharingState.writeReason ?? null;
    const usesOwnerSignIn = !sharingBlocked && sharingState.usesOwnerSignIn === true;
    // initialTab/initialAccess/initialShares seed the first render only (the effects below load the live values).
    const [tab, setTab] = React.useState(initialTab);
    const [access, setAccess] = React.useState(initialAccess);
    const [title, setTitle] = React.useState(initialTitle || "");
    const [shares, setShares] = React.useState(Array.isArray(initialShares) ? initialShares : []);          // committed baseline
    const [draftShares, setDraftShares] = React.useState(Array.isArray(initialShares) ? initialShares : []); // staged, applied on Apply
    const [shareStateUnverified, setShareStateUnverified] = React.useState(false);
    const [visibility, setVisibility] = React.useState(initialAccess?.visibility || "private");
    const [granteeQuery, setGranteeQuery] = React.useState("");
    const [granteeAccess, setGranteeAccess] = React.useState(writeReason ? "read" : "write");
    const [directory, setDirectory] = React.useState([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    // Session workspaces: the view loads with the session stats; the raw
    // view keeps its identity until the next load, so selecting it is cheap.
    const canWorkspace = typeof controller.transport?.setSessionWorkspace === "function";
    const rawWorkspace = useControllerSelector(controller, (state) => state.sessionStats?.bySessionId?.[sessionId]?.workspace || null);
    const workspace = normalizeSessionWorkspaceView(rawWorkspace, sessionId);
    React.useEffect(() => {
        if (canWorkspace) controller.ensureSessionStats?.().catch?.(() => {});
    }, [controller, sessionId, canWorkspace]);

    React.useEffect(() => {
        let cancelled = false;
        setAccess(null);
        setShares([]);
        setDraftShares([]);
        setShareStateUnverified(false);
        setVisibility("private");
        setGranteeQuery("");
        setError(null);
        controller.transport.getSessionAccess(sessionId)
            .then((a) => { if (!cancelled && a) { setAccess(a); setVisibility(a.visibility || "private"); } })
            .catch(() => {});
        // Member directory for name autocomplete (excludes synthetic principals).
        if (allowSharing && typeof controller.transport.listKnownUsers === "function") {
            controller.transport.listKnownUsers({ limit: 500 })
                .then((users) => { if (!cancelled) setDirectory(Array.isArray(users) ? users : []); })
                .catch(() => {});
        }
        return () => { cancelled = true; };
    }, [controller, sessionId, allowSharing]);

    const loadShares = React.useCallback(() => {
        controller.transport.listSessionShares(sessionId)
            .then((rows) => {
                const list = Array.isArray(rows) ? rows : [];
                setShares(list);
                setDraftShares(list);
                setShareStateUnverified(false);
            })
            .catch(() => {
                setShares([]);
                setDraftShares([]);
                setShareStateUnverified(true);
            });
    }, [controller, sessionId]);
    React.useEffect(() => { if (allowSharing) loadShares(); }, [loadShares, allowSharing]);

    const run = async (fn) => {
        setBusy(true); setError(null);
        try { await fn(); onChanged?.(); }
        catch (err) {
            // A refusal of the session identity's policy after a stale read: the session's decision is replaced and read
            // again; the refused change is not retried.
            const refusal = err?.code === SHARING_DISABLED_BY_IDENTITY_POLICY ? err : err?.cause?.code === SHARING_DISABLED_BY_IDENTITY_POLICY ? err.cause : null;
            if (refusal) await controller.applySharingRefusal?.(sessionId, refusal);
            setError(refusal ? (refusal.sharing?.reason || refusal.message) : (err?.message || String(err)));
        }
        finally { setBusy(false); }
    };

    const saveTitle = () => run(async () => {
        await controller.transport.renameSession(sessionId, title.trim());
        await controller.refreshSessions?.();
    });
    // Resolve the typed text to a directory member (by name, email, or id).
    // Falls back to treating the text as a raw subject for a not-yet-seen user.
    const resolveGrantee = (text) => {
        const q = text.trim().toLowerCase();
        if (!q) return null;
        const match = directory.find((u) =>
            (u.displayName && u.displayName.toLowerCase() === q)
            || (u.email && u.email.toLowerCase() === q)
            || (u.subject && u.subject.toLowerCase() === q));
        if (match) return match;
        return { provider: principal?.provider || "dev", subject: text.trim(), email: null, displayName: null };
    };
    const shareKey = (r) => `${r.provider}${r.subject}`;
    // Access edits are staged into draftShares/visibility and committed only
    // on Apply, so the button is a deliberate, satisfying confirmation.
    const stageGrant = (grantee) => {
        const key = shareKey(grantee);
        setDraftShares((cur) => [
            ...cur.filter((r) => shareKey(r) !== key),
            { provider: grantee.provider, subject: grantee.subject, email: grantee.email ?? null, displayName: grantee.displayName ?? null, access: granteeAccess },
        ]);
        setGranteeQuery("");
    };
    const addGrant = () => {
        const grantee = resolveGrantee(granteeQuery);
        if (grantee) stageGrant(grantee);
    };
    const stageRevoke = (row) => {
        const key = shareKey(row);
        setDraftShares((cur) => cur.filter((r) => shareKey(r) !== key));
    };
    const stageRestore = (row) => {
        const key = shareKey(row);
        setDraftShares((cur) => [...cur.filter((r) => shareKey(r) !== key), row]);
    };

    // Autocomplete suggestions: directory members matching the query, minus
    // the owner and anyone already granted.
    const grantedKeys = new Set(draftShares.map(shareKey));
    const ownerKey = access?.owner ? `${access.owner.provider}${access.owner.subject}` : null;
    const q = granteeQuery.trim().toLowerCase();
    const suggestions = q
        ? directory.filter((u) => {
            const key = shareKey(u);
            if (key === ownerKey || grantedKeys.has(key)) return false;
            return (u.displayName && u.displayName.toLowerCase().includes(q))
                || (u.email && u.email.toLowerCase().includes(q))
                || (u.subject && u.subject.toLowerCase().includes(q));
        }).slice(0, 25)
        : [];
    const canManage = Boolean(access?.canManage);
    const sharingRestricted = Boolean(access?.isSystem);
    // Dirty = staged access differs from the committed baseline (the `:level`
    // suffix catches a grant whose access level changed).
    const baselineVisibility = access?.visibility || "private";
    const previousSharingBlocked = React.useRef(sharingBlocked);
    React.useEffect(() => {
        const wasBlocked = previousSharingBlocked.current;
        previousSharingBlocked.current = sharingBlocked;
        if (!sharingBlocked || wasBlocked) return;
        // A policy refusal invalidates widening drafts, not staged cleanup of existing access.
        // Initial grant hydration is not a permission change and must not stage removals.
        setVisibility((current) => current === "private" ? current : baselineVisibility);
        const committed = new Map(shares.map((row) => [shareKey(row), row]));
        setDraftShares((current) => current.flatMap((row) => {
            const existing = committed.get(shareKey(row));
            return existing ? [existing] : [];
        }));
        setGranteeQuery("");
    }, [sharingBlocked, baselineVisibility, shares]);
    const draftKeys = new Set(draftShares.map(shareKey));
    const removedShares = shares.filter((row) => !draftKeys.has(shareKey(row)));
    const draftSig = new Set(draftShares.map((r) => `${shareKey(r)}:${r.access}`));
    const baseSig = new Set(shares.map((r) => `${shareKey(r)}:${r.access}`));
    const sharesChanged = draftSig.size !== baseSig.size || [...draftSig].some((k) => !baseSig.has(k));
    const accessDirty = canManage && !shareStateUnverified && (visibility !== baselineVisibility || sharesChanged);
    const applyAccess = () => run(async () => {
        const reconcileAfterMutationFailure = async (operation, failure) => {
            const rows = await controller.transport.listSessionShares(sessionId).catch(() => null);
            if (Array.isArray(rows)) {
                setShares(rows);
                setDraftShares(rows);
                setShareStateUnverified(false);
                throw failure;
            }
            setShareStateUnverified(true);
            throw Object.assign(new Error(`${operation} failed and the grant list could not be verified. Close and reopen Access before changing grants.`), {
                cause: failure,
            });
        };
        const commitGrant = (row) => setShares((cur) => [
            ...cur.filter((candidate) => shareKey(candidate) !== shareKey(row)),
            row,
        ]);
        const commitRevoke = (key) => {
            setShares((cur) => cur.filter((candidate) => shareKey(candidate) !== key));
            setDraftShares((cur) => cur.filter((candidate) => shareKey(candidate) !== key));
        };

        if (visibility !== baselineVisibility) {
            await controller.transport.setSessionVisibility(sessionId, visibility);
            setAccess((cur) => cur ? { ...cur, visibility } : cur);
        }
        const baseByKey = new Map(shares.map((r) => [shareKey(r), r]));
        const draftByKey = new Map(draftShares.map((r) => [shareKey(r), r]));
        for (const [key, r] of draftByKey) {
            const b = baseByKey.get(key);
            if (!b || b.access !== r.access) {
                try {
                    await controller.transport.grantSessionShare(
                        sessionId,
                        { provider: r.provider, subject: r.subject, email: r.email ?? null, displayName: r.displayName ?? null },
                        r.access,
                    );
                } catch (failure) {
                    await reconcileAfterMutationFailure("Grant", failure);
                }
                commitGrant(r);
            }
        }
        for (const [key, r] of baseByKey) {
            if (!draftByKey.has(key)) {
                try {
                    await controller.transport.revokeSessionShare(sessionId, { provider: r.provider, subject: r.subject });
                } catch (failure) {
                    await reconcileAfterMutationFailure("Revoke", failure);
                }
                commitRevoke(key);
            }
        }
        const rows = await controller.transport.listSessionShares(sessionId).catch(() => null);
        if (Array.isArray(rows)) {
            setShares(rows);
            setDraftShares(rows);
            setShareStateUnverified(false);
        }
        const a = await controller.transport.getSessionAccess(sessionId).catch(() => null);
        if (a) { setAccess(a); setVisibility(a.visibility || "private"); }
        controller.dispatch({ type: "ui/status", text: "Access updated." });
    });
    const switchModel = onSwitchModel || (() => {
        onClose();
        controller.openSwitchModelPicker().catch((err) => {
            controller.dispatch({ type: "ui/status", text: err?.message || String(err) || "Failed to switch model" });
        });
    });
    const modelLabel = currentModel
        ? (currentReasoningEffort ? `${currentModel}:${currentReasoningEffort}` : currentModel)
        : "—";
    // Access is owner/admin-only; hide the tab entirely for viewers who can
    // only rename/switch model on their own session.
    const tabs = [
        { id: "general", label: "General" },
        ...(allowSharing && canManage ? [{ id: "access", label: "Access" }] : []),
    ];
    const activeTab = tabs.some((t) => t.id === tab) ? tab : "general";
    // Regenerate is a change-this-session action, so it belongs here rather
    // than in the terminal picker. Service sessions (⚗ machinery) never regen.
    const canRegenerate = typeof controller.transport?.regenerateSession === "function";
    const stop = (e) => e.stopPropagation();
    const overlay = React.createElement("div", { className: "ps-share-overlay", onClick: onClose },
        React.createElement("div", { className: "ps-share-modal", onClick: stop },
            React.createElement("div", { className: "ps-share-modal-head" },
                React.createElement("span", null, "Manage session"),
                React.createElement("button", { className: "ps-modal-close", onClick: onClose, "aria-label": "Close", title: "Close" }, "✕")),

            // ── Tab bar (part of the frame: it must not scroll away) ──
            React.createElement("div", { className: "ps-manage-tabs", role: "tablist" },
                tabs.map((t) => React.createElement("button", {
                    key: t.id,
                    type: "button",
                    role: "tab",
                    "aria-selected": activeTab === t.id ? "true" : "false",
                    className: `ps-manage-tab${activeTab === t.id ? " is-active" : ""}`,
                    onClick: () => setTab(t.id),
                }, t.label))),

            React.createElement("div", { className: "ps-share-modal-body" },
            // ── General: rename + model ───────────────────────────────
            activeTab === "general" ? React.createElement(React.Fragment, null,
                React.createElement("div", { className: "ps-share-section-label" }, "Name"),
                React.createElement("div", { className: "ps-share-add-row" },
                    titlePrefix
                        ? React.createElement("span", { className: "ps-manage-title-prefix", title: "The agent's name stays in front" }, `${titlePrefix}:`)
                        : null,
                    React.createElement("input", {
                        className: "ps-share-add-input", placeholder: "Session title",
                        value: title, disabled: busy, maxLength: RENAME_SESSION_MAX_LENGTH,
                        "aria-label": titlePrefix ? `Session title after ${titlePrefix}` : "Session title",
                        onChange: (e) => setTitle(e.target.value),
                        onKeyDown: (e) => { if (e.key === "Enter") saveTitle(); },
                    }),
                    React.createElement("button", { className: "ps-mini-button", disabled: busy || !title.trim(), onClick: saveTitle }, "Save")),
                React.createElement("div", { className: "ps-share-section-label" }, "Model"),
                React.createElement("div", { className: "ps-share-section-sub" }, "The model this session uses on its next turn."),
                React.createElement("div", { className: "ps-share-add-row" },
                    React.createElement("span", { className: "ps-manage-model-current" }, modelLabel),
                    React.createElement("button", { className: "ps-mini-button", disabled: busy, onClick: switchModel }, "Switch model…")),
                canWorkspace ? React.createElement(React.Fragment, null,
                    React.createElement("div", { className: "ps-share-section-label" }, "Workspace"),
                    React.createElement("div", { className: "ps-share-section-sub" },
                        "The folder this session works in. A running turn finishes first; the next turn runs in the new folder. No files are deleted."),
                    React.createElement("div", { className: "ps-share-add-row" },
                        React.createElement("span", { className: "ps-manage-model-current ps-manage-workspace-current" },
                            describeSessionWorkspace(workspace).current),
                        React.createElement("button", {
                            className: "ps-mini-button", disabled: busy,
                            onClick: () => { onClose(); controller.handleCommand(UI_COMMANDS.OPEN_SET_WORKSPACE).catch(() => {}); },
                        }, "Set…"),
                        workspace?.actions.clear ? React.createElement("button", {
                            className: "ps-mini-button", disabled: busy,
                            onClick: () => { onClose(); controller.handleCommand(UI_COMMANDS.CLEAR_WORKSPACE).catch(() => {}); },
                        }, "Clear") : null,
                        workspace?.actions.retry ? React.createElement("button", {
                            className: "ps-mini-button", disabled: busy,
                            onClick: () => { onClose(); controller.handleCommand(UI_COMMANDS.RETRY_WORKSPACE).catch(() => {}); },
                        }, "Retry now") : null,
                        // The side pane's Workspace tab, also while the pane is hidden.
                        portalWorkspaceFiles ? React.createElement("button", {
                            className: "ps-mini-button",
                            title: "Show the session's folders and files in the side pane",
                            onClick: () => { onClose(); controller.handleCommand(UI_COMMANDS.OPEN_WORKSPACE_FILES).catch(() => {}); },
                        }, "Files") : null),
                    // Section 4.11: folders the deployment gives every session; not in the record.
                    describeSessionWorkspace(workspace).defaults ? React.createElement("div", { className: "ps-share-section-sub ps-manage-workspace-defaults" },
                        describeSessionWorkspace(workspace).defaults) : null) : null,
                React.createElement(SessionSandboxSection, { controller, sessionId }),
                canRegenerate ? React.createElement(React.Fragment, null,
                    React.createElement("div", { className: "ps-share-section-label" }, "Context"),
                    React.createElement("div", { className: "ps-share-section-sub" },
                        "Rebuild this session's working context from its summary. The transcript is archived and the session keeps running — it is not a terminal action."),
                    React.createElement("div", { className: "ps-share-add-row" },
                        React.createElement("button", {
                            className: "ps-mini-button ps-manage-regenerate",
                            disabled: busy,
                            onClick: () => { onClose(); controller.handleCommand(UI_COMMANDS.REGENERATE_SESSION).catch(() => {}); },
                        },
                        React.createElement(LifecycleGlyph),
                        React.createElement("span", null, "Regenerate context…")))) : null)
                : null,

            // ── Access (owner / admin only) ───────────────────────────
            (activeTab === "access" && canManage) ? React.createElement(React.Fragment, null,
                sharingRestricted ? React.createElement("div", { className: "ps-share-section-sub" },
                    "System session sharing is controlled by deployment policy. Existing individual grants are inactive and can be removed; after Apply, they cannot be added back while this remains a system session.") : null,
                React.createElement("div", { className: "ps-share-section-label" }, "General access"),
                sharingRestricted
                    ? React.createElement("div", { className: "ps-share-section-sub" },
                        access?.systemVisibility === "admin"
                            ? "Effective access: only admins can view or manage this system session."
                            : access?.systemVisibility === "read"
                                ? "Effective access: everyone signed in can read this system session; only admins can manage it."
                                : "Effective access follows the deployment's system-session policy; the stored visibility is not used.")
                    : React.createElement(React.Fragment, null,
                        React.createElement("div", { className: "ps-share-section-sub" }, "The baseline level for everyone signed in to this workspace."),
                        // Why the shared levels and new grants are off, beside the controls it explains.
                        sharingBlocked ? React.createElement(SharingPolicyNote, { id: sharingNoteId, reason: sharingState.reason }) : null,
                        writeReason ? React.createElement(SharingPolicyNote, { id: sharingNoteId, reason: writeReason }) : null,
                        usesOwnerSignIn && !writeReason ? React.createElement(SharingPolicyNote, { id: sharingNoteId, reason: SHARED_SIGN_IN_WARNING }) : null,
                        ["private", "shared_read", "shared_write"].map((value) =>
                            React.createElement("label", { key: value, className: `ps-share-radio${visibility === value ? " is-active" : ""}`,
                                ...(value !== "private" ? blockedTitle : {}),
                                ...(value === "shared_write" && writeReason ? { title: writeReason } : {}) },
                                React.createElement("input", {
                                    type: "radio", name: "visibility", checked: visibility === value,
                                    disabled: busy, onChange: () => setVisibility(value),
                                    // Narrowing to private stays open; widening is refused by the identity's policy.
                                    ...(value !== "private" ? blockedAttrs : {}),
                                    ...(value === "shared_write" && writeReason ? { disabled: true, "aria-describedby": sharingNoteId } : {}),
                                    ...(value === "shared_write" && usesOwnerSignIn ? { "aria-describedby": sharingNoteId } : {}),
                                }),
                                React.createElement("span", { className: "ps-share-radio-glyph" }, VISIBILITY_META[value].glyph),
                                React.createElement("span", null, VISIBILITY_META[value].label),
                                React.createElement("span", { className: "ps-share-radio-hint" },
                                    value === "private" ? (usesOwnerSignIn ? "only you" : "only you and admins")
                                        : value === "shared_read" ? "everyone here can view"
                                            : "everyone here can view and send")))),
                React.createElement("div", { className: "ps-share-section-label" }, "Special access"),
                React.createElement("div", { className: "ps-share-section-sub" },
                    sharingRestricted
                        ? "Stored grants do not change system-session access. Remove a grant to clean it up, or Undo before Apply."
                        : "Give specific people more than the general level. A grant can only raise someone's access above it, never lower it — to restrict everyone, lower the general level."),
                shareStateUnverified
                    ? React.createElement("div", { className: "ps-share-empty" },
                        "Grant state could not be verified. Close and reopen Access before changing grants.")
                    : draftShares.length === 0 && removedShares.length === 0
                    ? React.createElement("div", { className: "ps-share-empty" },
                        sharingRestricted ? "No stored individual grants." : "No individual grants — everyone has the general access above.")
                    : React.createElement(React.Fragment, null,
                        draftShares.map((row) => React.createElement("div", { key: `${row.provider}/${row.subject}`, className: "ps-share-grant-row" },
                            React.createElement("span", { className: "ps-share-grant-name" }, row.displayName || row.subject),
                            React.createElement("span", { className: "ps-share-grant-access" }, sharingRestricted ? `inactive (${row.access})` : writeReason ? "can read" : `can ${row.access}`),
                            React.createElement("button", { className: "ps-mini-button", disabled: busy, onClick: () => stageRevoke(row) }, "Remove"))),
                        removedShares.map((row) => React.createElement("div", { key: `removed-${row.provider}/${row.subject}`, className: "ps-share-grant-row" },
                            React.createElement("span", { className: "ps-share-grant-name" }, row.displayName || row.subject),
                            React.createElement("span", { className: "ps-share-grant-access" }, "removed on Apply"),
                            React.createElement("button", { className: "ps-mini-button", disabled: busy, onClick: () => stageRestore(row) }, "Undo")))),
                !sharingRestricted && !shareStateUnverified ? React.createElement(React.Fragment, null,
                    React.createElement("div", { className: "ps-share-add-wrap" },
                        React.createElement("div", { className: "ps-share-add-row", ...blockedTitle },
                            React.createElement("input", {
                                className: "ps-share-add-input", placeholder: "Name, email, or id",
                                value: granteeQuery, disabled: busy, autoComplete: "off",
                                onChange: (e) => setGranteeQuery(e.target.value),
                                onKeyDown: (e) => { if (e.key === "Enter" && !sharingBlocked) addGrant(); },
                                ...blockedAttrs,
                            }),
                            React.createElement("select", {
                                className: "ps-share-add-select", value: granteeAccess, disabled: busy,
                                onChange: (e) => setGranteeAccess(e.target.value),
                                ...blockedAttrs,
                            },
                            React.createElement("option", { value: "read" }, "can read"),
                            React.createElement("option", { value: "write", disabled: Boolean(writeReason) }, "can write")),
                            React.createElement("button", { className: "ps-mini-button", disabled: busy || !granteeQuery.trim(),
                                onClick: sharingBlocked ? undefined : addGrant, ...blockedAttrs }, "Add")),
                        suggestions.length > 0 && !sharingBlocked
                            ? React.createElement("div", { className: "ps-share-suggestions" },
                                suggestions.map((u) => React.createElement("button", {
                                    key: `${u.provider}/${u.subject}`,
                                    type: "button", className: "ps-share-suggestion", disabled: busy,
                                    onClick: () => stageGrant(u),
                                },
                                React.createElement("span", { className: "ps-share-suggestion-name" }, u.displayName || u.subject),
                                u.email ? React.createElement("span", { className: "ps-share-suggestion-email" }, u.email) : null)))
                            : null),
                    React.createElement("div", { className: "ps-share-foot-hint" },
                        "Sharing applies to this session and its sub-agents. Suggestions are people who have "
                        + "signed in before — you can also grant by email to someone who hasn't; it takes effect "
                        + "when they first sign in.")) : null,
                )
                : null),
            // Pinned footer: the commit action never scrolls out of reach.
            (activeTab === "access" && canManage)
                ? React.createElement("div", { className: "ps-manage-apply-bar is-footer" },
                    React.createElement("span", { className: "ps-share-section-sub" },
                        shareStateUnverified
                            ? "Grant state unverified. Reopen Access before applying changes."
                            : accessDirty ? "Unsaved access changes." : "No changes to apply."),
                    React.createElement("button", {
                        className: "ps-mini-button ps-manage-apply",
                        disabled: busy || !accessDirty,
                        onClick: applyAccess,
                    }, "Apply"))
                : null,
            error ? React.createElement("div", { className: "ps-share-error" }, error) : null));
    return portalShareOverlay(overlay);
}

/**
 * Why a session in a workflow agent state's subtree has no composer (design 03 human-input denial), in the terminal's
 * words (workflowInputNoteText): the reason the server reports first (review UI-17), then `To change this, message
 * <the session that owns the Workflow>.` when that session is loaded (with no reason, `Read-only. To change this, message
 * <that session>.`), else the controlling agent's session by its short id. Text only.
 */
function workflowInputNote(access, byId = null) {
    const controlling = access?.workflowInput?.controllingSessionId;
    return workflowInputNoteText(access?.workflowInput?.reason, controlling, controlling ? byId?.[controlling]?.title ?? null : null);
}

function SessionComposer({ controller, onReadOnlyFocus = null, mobile = false, compact = false, autoFocus = !mobile }) {
    const modal = useControllerSelector(controller, state => state.ui.modal);
    const session = useControllerSelector(controller, state => state.sessions.byId[state.sessions.activeSessionId]);
    const mayBeWorkflowStep = useControllerSelector(controller, state => workflowInputPolicyApplies(state, state.sessions.activeSessionId));
    const accessRead = useActiveSessionAccess(controller, session?.sessionId, session?.isGroup);
    const { access } = accessRead;
    const isWorkflow = session?.sessionKind === "workflow";
    // A session in a workflow agent state's subtree takes no prompts from people (design 03; the server refuses them too).
    const workflowInputDenied = access?.canSendPrompt === false;
    // A session that may be one waits for the server's word first (owner decision q18).
    const inputWait = workflowInputWait(controller, mayBeWorkflowStep, accessRead);
    const readOnly = session?.serviceKind || isWorkflow || access?.canWrite === false || workflowInputDenied || Boolean(inputWait);
    React.useLayoutEffect(() => { if (readOnly && !modal) onReadOnlyFocus?.(); }, [readOnly, modal, onReadOnlyFocus]);
    // A workflow session has no composer bar at all (flow-09): its screen names the workflow, and nobody types into it.
    if (!session || session.isGroup || modal || isWorkflow) return null;
    return React.createElement("div", { className: "ps-chat-composer" }, readOnly
        ? (inputWait && !session.serviceKind && !workflowInputDenied
            ? React.createElement(WorkflowInputWait, { wait: inputWait, onRetry: () => accessRead.reload() })
            : React.createElement("div", { className: "ps-composer-readonly" }, session.serviceKind
                ? "⚗ Service session — runtime machinery. Its transcript is a read-only trace; it does not accept messages."
                : workflowInputDenied
                    ? workflowInputNote(access, controller.getState().sessions.byId)
                    : `You have view access to this session. Ask ${access.owner?.displayName || access.owner?.email || "the owner"} for write access to participate.`))
        : React.createElement(PromptComposer, { controller, mobile, compact, autoFocus, active: true }));
}

// The compact focus views use their existing header for activity. The same
// selector powers the desktop footer, so stale-status and elapsed-time rules
// remain identical; queued prompt bodies stay readable in the transcript.
function SessionHeaderStatus({ controller, mobile = false }) {
    const view = useControllerSelector(controller, (state) => {
        const activeSessionId = state.sessions.activeSessionId;
        const session = activeSessionId ? state.sessions.byId[activeSessionId] || null : null;
        const history = activeSessionId ? state.history.bySessionId.get(activeSessionId) || null : null;
        const outbox = activeSessionId && state.outbox?.bySessionId?.[activeSessionId]
            ? state.outbox.bySessionId[activeSessionId]
            : EMPTY_ARRAY;
        return {
            activeSessionId,
            session,
            chat: history?.chat || EMPTY_ARRAY,
            activity: history?.activity || EMPTY_ARRAY,
            outbox,
        };
    }, shallowEqualObject);
    const spinnerFrame = useSpinnerFrame(view.session?.status === "running");
    const selectorState = React.useMemo(() => ({
        sessions: {
            activeSessionId: view.activeSessionId,
            byId: view.activeSessionId && view.session ? { [view.activeSessionId]: view.session } : {},
        },
        history: {
            bySessionId: view.activeSessionId
                ? new Map([[view.activeSessionId, { chat: view.chat, activity: view.activity }]])
                : new Map(),
        },
        outbox: {
            bySessionId: view.activeSessionId ? { [view.activeSessionId]: view.outbox } : {},
        },
    }), [view.activeSessionId, view.session, view.chat, view.activity, view.outbox]);
    const activity = selectLiveActivityLines(selectorState, { spinnerFrame, maxWidth: mobile ? 59 : 120 });
    const textOf = runs => runs?.map(run => run.text || "").join("");
    const time = textOf(activity[0]?.filter(run => run.keep));
    const status = textOf(activity[0])
        || (view.session ? String(view.session.status || "idle").replace(/^./, c => c.toUpperCase()) : "");
    const messages = selectActiveOutboxMessages(selectorState);
    const queue = ["pending", "queued", "steering", "cancelling", "rejected", "undelivered"].map(phase => {
        const count = messages.filter(message => message.pendingPhase === phase).length;
        if (!count) return "";
        return phase === "undelivered" ? `${count} not delivered` : `${count} ${phase}`;
    }).filter(Boolean).join(" · ");
    return React.createElement("div", { className: "ps-mobile-session-status", "aria-label": "Session status" },
        React.createElement("span", { className: "ps-mobile-activity", title: status }, time ? status.slice(0, -time.length) : status),
        time ? React.createElement("span", { className: "ps-mobile-call-time" }, time) : null,
        queue ? React.createElement("span", { className: "ps-mobile-queue", title: queue }, queue) : null);
}

function HistoryUpGlyph() {
    return React.createElement(Glyph, null,
        React.createElement("path", { d: "M12 19V5m-5 5 5-5 5 5" }));
}

function HistorySpinnerGlyph() {
    return React.createElement(Glyph, null,
        React.createElement("path", { d: "M20.5 12a8.5 8.5 0 1 1-8.5-8.5" }));
}

function HistoryLoadIndicator({ loading, manual, pullDistance, onManualLoad }) {
    const ready = pullDistance >= TOUCH_TOP_PULL_THRESHOLD_PX;
    const label = loading ? "Loading earlier messages…"
        : manual ? "Load older messages"
            : ready ? "Release to load earlier messages"
                : "Pull for earlier messages";
    return React.createElement("div", {
        className: `ps-history-load${loading ? " is-loading" : ""}${manual ? " is-manual" : ""}${ready ? " is-ready" : ""}`,
        style: pullDistance > 0 ? { "--ps-history-pull": `${Math.min(pullDistance, TOUCH_TOP_PULL_MAX_PX)}px` } : undefined,
        role: "status", "aria-live": "polite",
    },
        React.createElement("span", { className: "ps-history-track", "aria-hidden": "true" },
            React.createElement("span", { className: "ps-history-tick is-first" }),
            React.createElement("span", { className: "ps-history-tick is-second" }),
            React.createElement("span", { className: "ps-history-marker" },
                loading ? React.createElement(HistorySpinnerGlyph) : React.createElement(HistoryUpGlyph),
                loading ? React.createElement("span", { className: "ps-history-text-spinner" },
                    ["|", "/", "—", "\\"].map((frame, index) => React.createElement("span", { key: index }, frame))) : null)),
        manual && !loading
            ? React.createElement("button", { type: "button", className: "ps-mini-button ps-load-older-button", onClick: onManualLoad }, label)
            : React.createElement("span", { className: "ps-history-label" }, label));
}

/**
 * The queued-prompts strip: its header and one line block per message, each
 * shown once, with its phase ("↪ steering", "Cancelling…") and notice. On a
 * desktop a click on a queued or pending line selects it in the composer
 * (as ↑ does), where Steer and ✕ act on it; phones have no line selection.
 * On phones the strip scrolls inside a bounded height, so the composer stays
 * on screen.
 */
function OutboxStrip({ controller, sessionId, header, blocks, theme }) {
    const phone = useMediaQuery(PHONE_MEDIA_QUERY);
    const selectedItemId = useControllerSelector(controller, (state) => (
        state.ui.promptEdit?.sessionId === sessionId ? state.ui.promptEdit.itemId : null
    ));
    return React.createElement("div", { className: "ps-outbox-strip", "data-testid": "queued-actions", "data-session-id": sessionId },
        React.createElement(Line, { line: normalizeLines([header])[0], theme }),
        blocks.map((block) => {
            const selectable = !phone && OUTBOX_SELECTABLE_PHASES.has(block.phase);
            const select = () => controller.enterPendingPromptEdit(sessionId, block.itemId);
            return React.createElement("div", {
                key: block.itemId,
                className: `ps-queued-item is-${block.phase}${selectable ? " is-selectable" : ""}${selectedItemId === block.itemId ? " is-selected" : ""}`,
                "data-testid": "queued-item",
                "data-phase": block.phase,
                "data-item-id": block.itemId,
                "data-selected": selectedItemId === block.itemId ? "true" : undefined,
                ...(selectable ? {
                    role: "button",
                    tabIndex: 0,
                    title: "Select this message (Steer or delete it from the composer)",
                    // Keeps focus (and the caret) in the composer.
                    onMouseDown: (event) => event.preventDefault(),
                    onClick: select,
                    onKeyDown: (event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        select();
                    },
                } : {}),
            },
            React.createElement("div", { className: "ps-queued-item-lines" },
                normalizeLines(block.lines).map((line, index) => React.createElement(Line, { key: index, line, theme }))),
            block.phaseLabel
                ? React.createElement("span", { className: "ps-queued-item-phase", role: "status" }, block.phaseLabel)
                : null,
            block.phase === "undelivered"
                ? React.createElement("button", {
                    type: "button",
                    className: "ps-mini-button ps-queued-dismiss",
                    "data-testid": "dismiss-undelivered",
                    "aria-label": "Dismiss undelivered message",
                    onClick: () => controller.cancelOutboxItem(sessionId, block.itemId),
                }, "Dismiss")
                : null,
            block.notice
                ? React.createElement("div", { className: "ps-queued-item-notice", role: "status", "data-testid": "queued-notice" }, block.notice)
                : null);
        }));
}
const OUTBOX_SELECTABLE_PHASES = new Set(["pending", "queued", "cancelling"]);

function ChatReadingControl({ reading, onChange }) {
    const set = (patch) => onChange({ ...reading, ...patch });
    const full = reading.width == null;
    return React.createElement("div", { className: "ps-reading-control is-stacked" },
        React.createElement("label", { className: "ps-reading-switch" },
            React.createElement("input", {
                type: "checkbox",
                role: "switch",
                checked: reading.on,
                "aria-checked": reading.on,
                onChange: (event) => set({ on: event.target.checked }),
            }),
            "Reading column"),
        React.createElement("div", { className: "ps-reading-width" },
            React.createElement("span", null, "Maximum width"),
            React.createElement("button", {
                type: "button",
                className: full ? "is-on" : "",
                "aria-pressed": full,
                onClick: () => set({ width: null }),
            }, "Full"),
            full
                ? null
                : React.createElement("input", {
                    type: "range",
                    min: 480,
                    max: 1100,
                    step: 20,
                    value: reading.width,
                    "aria-label": "Maximum width",
                    onChange: (event) => set({ width: Number(event.target.value) }),
                }),
            React.createElement("span", null, full ? "Full" : String(reading.width)),
            full
                ? React.createElement("button", {
                    type: "button",
                    onClick: () => set({ width: 1100 }),
                }, "Set a maximum")
                : null),
        full
            ? null
            : React.createElement("span", { className: "ps-reading-align", role: "group", "aria-label": "Column alignment" },
                ["left", "center"].map((align) => React.createElement("button", {
                    key: align,
                    type: "button",
                    className: reading.align === align ? "is-on" : "",
                    "aria-pressed": reading.align === align,
                    onClick: () => set({ align }),
                }, align === "left" ? "Left" : "Center"))),
        !full && reading.align === "left"
            ? React.createElement("label", { className: "ps-reading-width" },
                React.createElement("span", null, "Left inset"),
                React.createElement("input", {
                    type: "range",
                    min: 0,
                    max: 160,
                    step: 4,
                    value: reading.pad,
                    "aria-label": "Left inset",
                    onChange: (event) => set({ pad: Number(event.target.value) }),
                }),
                React.createElement("span", null, String(reading.pad)))
            : null);
}

/**
 * Whether a Workflow is shown in the middle instead of a session (its session is not loaded, so the Workflow itself is the
 * active session). That screen has no zen or full screen: there is no session to make a rail of. The Workflow tab in the
 * right block has both, exactly as the canvas does (owner, 2026-11-06T06:28Z; replaces batch 6 f-02 and spec L1's "no
 * Zen or Full screen").
 */
function activeSessionIsWorkflow(state) {
    return activeSessionIsWorkflowSession(state);
}

/**
 * Whether the active session itself is a workflow (its session is not loaded, so it shows in the middle). The Workflow
 * tab beside an ordinary session is not (review UI-6): that session's canvas stays mounted, parked, with its page state.
 */
export function activeSessionIsWorkflowSession(state) {
    return state?.sessions?.byId?.[state?.sessions?.activeSessionId]?.sessionKind === "workflow";
}

/**
 * The middle column (Workflow Simplified, 06): always a session. A Workflow row selects the session of the session that owns it
 * (its Workflow shows in the right block's Workflow tab), so the active session is a workflow only when that session is
 * not loaded; the Workflow tab then shows it here. A Master of Agents panel that holds a Workflow shows the same Workflow
 * tab (spec 18: one screen for a Workflow everywhere; the old workflow screen, with its Notices and Publish review, is
 * no longer mounted).
 */
/**
 * "Waiting on your approval": the shown session (or a session in its tree) asked for the owner's sign-in and nobody
 * answered in time. The call failed closed; the button wakes the session, which asks again with a fresh request.
 */
function IdentityWaitingBar({ controller }) {
    const bar = useControllerSelector(controller, selectIdentityWaitingBar, shallowEqualObject);
    const parked = useControllerSelector(controller, selectIdentityParkedBar, shallowEqualObject);
    const [busy, setBusy] = React.useState(false);
    // A sign-in prompt the owner closed without answering: still open; Review shows it again.
    const parkedBar = parked
        ? React.createElement("div", { className: "ps-identity-waiting-bar", role: "status" },
            React.createElement("span", { className: "ps-identity-waiting-text" }, parked.text),
            React.createElement("button", {
                type: "button",
                className: "ps-identity-waiting-button",
                onClick: () => { void controller.reviewIdentityTokenRequest(parked.requestId); },
            }, parked.buttonLabel))
        : null;
    if (!bar) return parkedBar;
    const waitingBar = React.createElement("div", { className: "ps-identity-waiting-bar", role: "status" },
        React.createElement("span", { className: "ps-identity-waiting-text" }, bar.text),
        React.createElement("button", {
            type: "button",
            className: "ps-identity-waiting-button",
            disabled: busy,
            onClick: () => {
                setBusy(true);
                Promise.resolve(controller.wakeIdentityWaitingSession(bar.sessionId)).finally(() => setBusy(false));
            },
        }, bar.buttonLabel));
    return parkedBar ? React.createElement(React.Fragment, null, parkedBar, waitingBar) : waitingBar;
}

function ChatPane(props) {
    const workflow = useControllerSelector(props.controller, state => state.sessions.byId[state.sessions.activeSessionId]?.sessionKind === "workflow");
    if (!workflow) return React.createElement(ChatTranscriptPane, props);
    return React.createElement(WorkflowTab, { controller: props.controller, mobile: Boolean(props.mobile) });
}

const AnimatedTitleRight = React.memo(function AnimatedTitleRight({ runs, animate = false, mobile = false, theme }) {
    const animatedDots = useAnimatedDots(animate);
    const rendered = React.useMemo(() => {
        const withDots = appendAnimatedDotsToRuns(runs, animate ? animatedDots : "");
        return mobile && withDots ? compactTitleRuns(withDots, 18) : withDots;
    }, [runs, animate, animatedDots, mobile]);
    if (!rendered) return null;
    return Array.isArray(rendered)
        ? React.createElement(Runs, { runs: rendered, theme })
        : flattenTitleText(rendered);
});

const LiveActivityStickyStrip = React.memo(function LiveActivityStickyStrip({ controller, sessionId, theme, maxWidth = 120 }) {
    const view = useControllerSelector(controller, (state) => {
        const session = sessionId ? state.sessions.byId[sessionId] || null : null;
        const history = sessionId ? state.history.bySessionId.get(sessionId) || null : null;
        return {
            session,
            status: session ? String(session.status || "").toLowerCase() : "",
            chat: history?.chat || EMPTY_ARRAY,
            activity: history?.activity || EMPTY_ARRAY,
        };
    }, shallowEqualObject);
    const spinnerFrame = useSpinnerFrame(view.status === "running");
    const lines = React.useMemo(() => {
        if (view.status !== "running" || !sessionId || !view.session || view.session.isGroup) return EMPTY_ARRAY;
        const selectorState = {
            sessions: {
                activeSessionId: sessionId,
                byId: { [sessionId]: view.session },
            },
            history: {
                bySessionId: new Map([[sessionId, { chat: view.chat, activity: view.activity }]]),
            },
        };
        return normalizeLines(selectLiveActivityLines(selectorState, { spinnerFrame, maxWidth }));
    }, [sessionId, view.session, view.status, view.chat, view.activity, spinnerFrame, maxWidth]);
    if (lines.length === 0) return null;
    return React.createElement(React.Fragment, null,
        lines.map((line, index) => React.createElement(Line, { key: `bottom-sticky:${index}`, line, theme })));
});

function ChatTranscriptPane({ controller, mobile = false, fullWidth = false, showComposer = true, onEnterZen = null, activityInHeader = false, readingColumn = false, workflowLog = false }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    // Only the main desktop chat opts in. Master of Agents panels, zen, and
    // the phone chat pass readingColumn false, so this setting cannot reach them.
    const storedReading = useControllerSelector(controller, (state) => state.ui.chatReading);
    const reading = readingColumn && storedReading?.on && Number.isFinite(storedReading.width)
        ? storedReading
        : null;
    const viewState = useControllerSelector(controller, (state) => {
        const activeSessionId = state.sessions.activeSessionId;
        const activeSession = activeSessionId ? state.sessions.byId[activeSessionId] || null : null;
        const activeSessionIsGroup = Boolean(activeSession?.isGroup);
        const layout = computeStateLayout(state);
        const paneWidth = fullWidth || mobile
            ? layout.totalWidth
            : layout.leftWidth;
        const contentWidth = Math.max(20, paneWidth - 4);
        const activeCollapseBadgeCount = activeSessionId && activeSession && !activeSessionIsGroup
            ? selectSessionCollapseBadgeCount(state, activeSessionId)
            : 0;
        const activeGrowsWorkflows = Boolean(
            activeSessionId
            && activeSession
            && !activeSessionIsGroup
            && !activeSession.isSystem
            && sessionGrowsWorkflows(state, activeSessionId),
        );
        const activeInputPolicy = activeSessionId ? state.ui.workflowInputPolicies?.[activeSessionId] || null : null;
        const activeControllingSession = activeInputPolicy?.controllingSessionId
            ? state.sessions.byId[activeInputPolicy.controllingSessionId] || null
            : null;
        return {
            activeSessionId,
            activeSession,
            activeHistory: activeSessionId ? state.history.bySessionId.get(activeSessionId) || null : null,
            // A workflow's step log shows the selected run's entries (UI-8), from the selection's own read (R2-UI-3): its
            // kind, run and error as plain values, so the shallow comparison sees a change.
            ...(() => {
                const scope = workflowLog && activeSessionId ? workflowStepLogScope(state.ui.workflowViews?.[activeSessionId]) : { kind: "all" };
                return { logScope: scope.kind, logRunId: scope.kind === "run" ? scope.runId : null, logError: scope.kind === "failed" ? scope.error : null };
            })(),
            // A shared empty array, not a literal: a fresh [] per call failed
            // the shallow-equal check on every dispatch and re-rendered the
            // whole pane, transcript included, on every keystroke.
            activeOutbox: activeSessionId && state.outbox?.bySessionId?.[activeSessionId]
                ? state.outbox.bySessionId[activeSessionId]
                : EMPTY_ARRAY,
            branding: state.branding,
            agentTitles: state.agentTitles,
            connection: state.connection,
            // Subscribe to the full catalog ONLY for group sessions (Members table);
            // ordinary sessions subscribe only to their own session record and primitives
            // so background updates to other sessions never re-render the transcript.
            sessionsById: activeSessionIsGroup ? state.sessions.byId : null,
            sessionsFlat: activeSessionIsGroup ? state.sessions.flat : null,
            activeCollapseBadgeCount,
            activeGrowsWorkflows,
            activeControllingSession,
            inspectorTab: state.ui.inspectorTab,
            // The session's recorded input policy: its question card says whether people may answer (T116).
            activeInputPolicy,
            // Review SF-D5: stored workflow test notices show only while the server says test mode is on.
            workflowTestMode: state.ui.workflowTestMode === true,
            // OF-S2-5: the session's title says when it has grown Workflows (its definitions read here).
            activeSessionDefinitions: activeSessionId ? state.ui.sessionDefinitions?.[activeSessionId] ?? null : null,
            // Whether it may be in a workflow agent state's subtree: its composer then waits for the server (q18).
            activeMayBeWorkflowStep: activeSessionId ? workflowInputPolicyApplies(state, activeSessionId) : false,
            activeSessionIsGroup,
            focused: state.ui.focusRegion === "chat",
            scroll: state.ui.scroll.chat,
            followBottom: state.ui.followBottom?.chat !== false,
            // Viewer identity — so the transcript can say "You" for the viewer's
            // own messages and name others (with an "(owner)" tag).
            authPrincipal: state.auth?.principal || null,
            contentWidth,
        };
    }, shallowEqualObject);
    const logHistory = React.useMemo(
        () => (workflowLog
            ? workflowStepLogHistory(viewState.activeHistory, { kind: viewState.logScope, runId: viewState.logRunId, error: viewState.logError })
            : viewState.activeHistory),
        [workflowLog, viewState.activeHistory, viewState.logScope, viewState.logRunId, viewState.logError],
    );
    const selectorState = React.useMemo(() => {
        let byId = viewState.sessionsById;
        let flat = viewState.sessionsFlat;
        if (!viewState.activeSessionIsGroup) {
            byId = {};
            flat = [];
            if (viewState.activeSessionId && viewState.activeSession) {
                byId[viewState.activeSessionId] = viewState.activeSession;
            }
            if (viewState.activeControllingSession?.sessionId) {
                byId[viewState.activeControllingSession.sessionId] = viewState.activeControllingSession;
            }
        }
        return {
            branding: viewState.branding,
            agentTitles: viewState.agentTitles,
            connection: viewState.connection,
            auth: { principal: viewState.authPrincipal },
            sessions: {
                activeSessionId: viewState.activeSessionId,
                byId: byId || {},
                flat: flat || [],
            },
            history: {
                bySessionId: viewState.activeSessionId && logHistory
                    ? new Map([[viewState.activeSessionId, logHistory]])
                    : new Map(),
            },
            outbox: {
                bySessionId: viewState.activeSessionId
                    ? { [viewState.activeSessionId]: viewState.activeOutbox }
                    : {},
            },
            ui: {
                inspectorTab: viewState.inspectorTab,
                workflowTestMode: viewState.workflowTestMode,
                ...(viewState.activeSessionId && viewState.activeSessionDefinitions
                    ? { sessionDefinitions: { [viewState.activeSessionId]: viewState.activeSessionDefinitions } } : {}),
                ...(viewState.activeSessionId && viewState.activeInputPolicy
                    ? { workflowInputPolicies: { [viewState.activeSessionId]: viewState.activeInputPolicy } } : {}),
            },
        };
    }, [
        logHistory,
        viewState.activeControllingSession,
        viewState.activeInputPolicy,
        viewState.activeOutbox,
        viewState.activeSession,
        viewState.activeSessionDefinitions,
        viewState.activeSessionId,
        viewState.activeSessionIsGroup,
        viewState.agentTitles,
        viewState.authPrincipal,
        viewState.branding,
        viewState.connection,
        viewState.inspectorTab,
        viewState.sessionsById,
        viewState.sessionsFlat,
        viewState.workflowTestMode,
    ]);
    // Character-cell content (code fences, tables, box art) wraps at the
    // pane's MEASURED width; the legacy-model width only covers the first
    // paint, before the panel node exists to measure.
    const [measuredCols, panelRef] = useMeasuredPaneColumns();
    const contentWidth = measuredCols ?? viewState.contentWidth;
    const chrome = React.useMemo(
        () => selectChatPaneChrome(selectorState, {
            width: contentWidth,
            ...(viewState.activeSessionIsGroup
                ? {}
                : {
                    collapseBadgeCount: viewState.activeCollapseBadgeCount,
                    growsWorkflows: viewState.activeGrowsWorkflows,
                }),
        }),
        [
            selectorState,
            contentWidth,
            viewState.activeSessionIsGroup,
            viewState.activeCollapseBadgeCount,
            viewState.activeGrowsWorkflows,
        ],
    );
    const titleRight = !workflowLog && chrome.titleRight
        ? React.createElement(AnimatedTitleRight, {
            runs: chrome.titleRight,
            animate: Boolean(chrome.animateTitleRight),
            mobile,
            theme,
        })
        : null;
    const [manualLoadingSessionId, setManualLoadingSessionId] = React.useState(null);
    // Scroll-up expands the transcript automatically until the soft cap, then
    // refuses — and the portal had no control to ask for more, so a busy
    // session's history became unreachable from the browser. Surface the
    // control exactly when the automatic path has given up.
    const showLoadOlder = Boolean(
        viewState.activeHistory?.hasOlderEvents
        && Number(viewState.activeHistory?.loadedEventCount || 0) >= AUTO_HISTORY_EVENT_SOFT_CAP,
    );
    // Width-independent memoized transcript blocks for standard chat sessions;
    // workflow step-log retains selectChatLines + workflowStepLogLines.
    const transcriptBlocks = React.useMemo(
        () => (workflowLog ? null : selectTranscriptBlocks(selectorState)),
        [workflowLog, selectorState],
    );
    const workflowLines = React.useMemo(() => {
        if (!workflowLog) return EMPTY_ARRAY;
        const transcriptLines = selectChatLines(selectorState, contentWidth, { tableMode: "sentinel" });
        // A workflow's step log says plainly that it is empty instead of showing the splash art (batch 5, g-06).
        return workflowStepLogLines(transcriptLines, logHistory);
    }, [workflowLog, selectorState, contentWidth, logHistory]);
    const outbox = React.useMemo(
        () => selectOutboxOverlayBlocks(selectorState, contentWidth, { tableMode: "sentinel" }),
        [selectorState, contentWidth],
    );
    const outboxStrip = outbox.header
        ? React.createElement(OutboxStrip, { controller, sessionId: viewState.activeSessionId, header: outbox.header, blocks: outbox.blocks, theme })
        : null;
    const liveActivityFooter = !activityInHeader && !workflowLog
        ? React.createElement(LiveActivityStickyStrip, {
            key: viewState.activeSessionId || "none",
            controller,
            sessionId: viewState.activeSessionId,
            theme,
            maxWidth: contentWidth,
        })
        : null;
    // Read-only gating: a view-only viewer (shared_read / read grant, no write)
    // gets an explanatory notice instead of the composer. The visibility chip
    // and Share affordance now live in the session list "Modify" modal and the
    // selected-session details, keeping the composer chrome minimal (mobile).
    const accessRead = useActiveSessionAccess(
        controller, viewState.activeSessionId, viewState.activeSessionIsGroup,
    );
    const { access } = accessRead;
    const navigationError = useControllerSelector(controller, selectNavigationError, shallowEqualObject);
    const composerBase = showComposer && !viewState.activeSessionIsGroup;
    // Service sessions (⚗ tree-scoped machinery, e.g. the regen distiller) are
    // read-only BY KIND: their transcript is the trace of runtime machinery,
    // never a conversation surface — no prompt for anyone, owner included.
    const activeIsService = Boolean(viewState.activeSession?.serviceKind);
    const activeIsWorkflow = viewState.activeSession?.sessionKind === "workflow";
    const workflowInputDenied = Boolean(access) && access.canSendPrompt === false;
    // A session that may be in a workflow agent state's subtree waits for the server's word first (owner decision q18).
    const inputWait = activeIsService || activeIsWorkflow ? null : workflowInputWait(controller, viewState.activeMayBeWorkflowStep, accessRead);
    const readOnly = activeIsService || activeIsWorkflow || (Boolean(access) && access.canWrite === false) || workflowInputDenied || Boolean(inputWait);
    const composer = composerBase
        ? React.createElement("div", { className: `ps-chat-composer${activeIsWorkflow ? " is-workflow" : ""}` },
            readOnly
                ? inputWait && !workflowInputDenied
                    ? React.createElement(WorkflowInputWait, { wait: inputWait, onRetry: () => accessRead.reload() })
                    : React.createElement("div", { className: "ps-composer-readonly" },
                    activeIsService
                        ? "⚗ Service session — runtime machinery. Its transcript is a read-only trace; it does not accept messages."
                        : activeIsWorkflow
                        ? WORKFLOW_COMPOSER_NOTE
                        : workflowInputDenied
                        ? workflowInputNote(access, controller.getState().sessions.byId)
                        : `You have view access to this session. Ask ${access.owner?.displayName || access.owner?.email || "the owner"} for write access to participate.`)
                : React.createElement(PromptComposer, { controller, mobile, active: true }))
        : null;
    const identityWaitingBar = composerBase && !readOnly
        ? React.createElement(IdentityWaitingBar, { controller })
        : null;

    // A failed deep-link intent with nothing else loaded replaces the pane
    // body with the nav-error empty state (the reducer refuses fallback
    // selection while the intent exists, so there is no transcript to show).
    const hasLoadableActiveSession = Boolean(viewState.activeSessionId && viewState.activeSession);
    if (navigationError && !hasLoadableActiveSession) {
        return React.createElement(Panel, {
            title: chrome.title,
            color: chrome.color,
            focused: viewState.focused,
            theme,
            className: "ps-chat-panel",
        },
        React.createElement("div", { className: "ps-empty-state ps-nav-error-state" },
            React.createElement("div", { className: "ps-nav-error-message" }, navigationError.message),
            navigationError.retryable
                ? React.createElement("button", {
                    type: "button",
                    className: "ps-mini-button",
                    onClick: () => controller.setNavigationIntent(navigationError.sessionId),
                }, "Retry")
                : null));
    }

    return React.createElement(ScrollLinesPanel, {
        controller,
        // The step log sits in the side pane's Step log panel, which has its own title (batch 6, r-3): no second header.
        title: workflowLog ? [] : mobile ? compactTitleRuns(chrome.title, 28) : chrome.title,
        titleRight,
        // Chat/Summary toggling lives on the top toolbar so the pane chrome
        // stays clean. The toolbar button is disabled for group sessions.
        actions: mobile && onEnterZen ? React.createElement(IconButton, { className: "ps-mini-button", icon: React.createElement(ExpandGlyph), label: "Enter mobile zen", onClick: onEnterZen }) : null,
        color: chrome.color,
        focused: viewState.focused,
        lines: workflowLines,
        blocks: transcriptBlocks,
        // Compact views (MoA panels, Zen) keep the strip at the end of the
        // transcript, where it scrolls; the others pin it above the composer.
        scrollTail: activityInHeader ? outboxStrip : null,
        scrollTailKey: activityInHeader ? outbox.revision : "",
        bottomStickyTop: activityInHeader ? null : outboxStrip,
        bottomStickyLines: EMPTY_ARRAY,
        bottomStickyFooter: liveActivityFooter,
        reserveBottomSticky: !activityInHeader && !workflowLog,
        scrollOffset: viewState.scroll,
        scrollMode: viewState.followBottom ? "bottom" : "top",
        stickyBottom: true,
        paneKey: "chat",
        historySessionId: viewState.activeSessionId,
        // Scopes the transcript's turn-control selectors to this session.
        dataSessionId: viewState.activeSessionId,
        historyPullEnabled: Boolean(viewState.activeHistory?.hasOlderEvents && !showLoadOlder),
        ariaLive: "polite",
        className: "is-wrapped",
        panelClassName: `ps-chat-panel${reading ? ` is-reading is-reading-${reading.align}` : ""}`,
        panelRef,
        bottomContent: identityWaitingBar && composer ? React.createElement(React.Fragment, null, identityWaitingBar, composer) : composer,
        topContent: ({ topPullDistance, loadingOlderHistory }) => {
            const loading = loadingOlderHistory || manualLoadingSessionId === viewState.activeSessionId;
            if (!showLoadOlder && topPullDistance <= 0 && !loading) return null;
            return React.createElement(HistoryLoadIndicator, {
                loading, manual: showLoadOlder, pullDistance: loading ? 0 : topPullDistance,
                onManualLoad: () => {
                    const sessionId = viewState.activeSessionId;
                    setManualLoadingSessionId(sessionId);
                    controller.handleCommand(UI_COMMANDS.EXPAND_HISTORY)
                        .catch(() => {})
                        .finally(() => setManualLoadingSessionId(current => current === sessionId ? null : current));
                },
            });
        },
        structuredBlocks: true,
        renderBody: null,
    });
}

/**
 * The desktop artifact reader: a full-height pane that takes over the right
 * column, replacing the inspector AND activity panes for as long as it is open.
 *
 * Why a takeover rather than one more box: an artifact worth opening from the
 * transcript is the thing you want to READ, and the previous arrangement gave
 * it the bottom third of a column it shared with a file list. The chat stays
 * beside it — that is the half of the split that matters — while everything
 * that was only ever context for the chat steps aside.
 *
 * ✕ hands the column back to the inspector/activity split, or re-collapses it
 * if it was already collapsed when the pane opened (see closeArtifactPane).
 */
function ArtifactTakeoverPane({ controller, onClose, maximized = false, onToggleMaximized = null }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const view = useControllerSelector(controller, (state) => {
        const id = state.files.selectedArtifactId || "";
        const slash = id.indexOf("/");
        return {
            sessionId: slash > 0 ? id.slice(0, slash) : null,
            filename: slash > 0 ? id.slice(slash + 1) : "",
            canPrev: controller.canStepArtifactPreview(-1),
            canNext: controller.canStepArtifactPreview(1),
        };
    }, shallowEqualObject);

    const descriptor = describeArtifact(view.filename);
    // A page whose policy does not render has no Rendered view, so it gets none of the rendering controls (Security F1).
    const pageRenders = useControllerSelector(controller,
        (state) => canvasFramePolicy(state?.sessions?.byId?.[view.sessionId], state?.ui).rendered);
    const storedHtmlViewMode = useControllerSelector(controller, (state) => state.files.htmlViewMode || "rendered");
    const htmlViewMode = pageRenders ? storedHtmlViewMode : "source";
    const htmlFitWidth = useControllerSelector(controller, (state) => Boolean(state.files.htmlFitWidth));
    const setHtmlFitWidth = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlFitWidth", enabled: next });
    }, [controller]);
    const setHtmlViewMode = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlViewMode", mode: next });
    }, [controller]);
    const htmlZoom = useControllerSelector(controller, (state) => Number(state.files.htmlZoom) || 1);
    const setHtmlZoom = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlZoom", zoom: next });
    }, [controller]);
    const step = React.useCallback((delta) => {
        controller.stepArtifactPreview(delta).catch(() => {});
    }, [controller]);

    // ‹ › as keys, not just buttons — the same navigation the phone overlay
    // has. Bound on the pane itself rather than the window so it cannot
    // hijack the arrow keys while the user is typing in the composer.
    const onKeyDown = React.useCallback((event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === "ArrowLeft" || event.key === "[") { event.preventDefault(); step(-1); return; }
        if (event.key === "ArrowRight" || event.key === "]") { event.preventDefault(); step(1); return; }
        // Escape steps down one rung: full screen first, then close.
        if (event.key === "Escape") { event.preventDefault(); if (maximized && onToggleMaximized) onToggleMaximized(); else onClose(); }
    }, [maximized, onClose, onToggleMaximized, step]);

    const deepLink = buildArtifactLinkUrl(view.sessionId, view.filename);

    return React.createElement("section", {
        className: "ps-artifact-pane",
        onKeyDown,
        tabIndex: -1,
        role: "region",
        "aria-label": `Artifact: ${view.filename || "none"}`,
    },
    React.createElement("header", { className: "ps-artifact-pane-bar" },
        // Rendered/Source lives HERE for HTML rather than in a second header
        // row below — one bar owns the artifact, the way the reference does.
        descriptor.kind === "page" && pageRenders
            ? React.createElement(HtmlViewModeToggle, { mode: htmlViewMode, setMode: setHtmlViewMode })
            : null,
        // The panel is chromeless in here, so this bar owns the fit control —
        // and this is the surface that needs it most: a fixed-width page in a
        // phone-width frame is exactly the case fitting exists for.
        descriptor.kind === "page" && htmlViewMode === "rendered"
            ? React.createElement(HtmlFitWidthToggle, { fitWidth: htmlFitWidth, setFitWidth: setHtmlFitWidth })
            : null,
        // Zoom belongs here for the same reason: it scales the ARTIFACT, not
        // the workspace, which is the whole distinction from browser zoom.
        descriptor.kind === "page" && htmlViewMode === "rendered"
            ? React.createElement(HtmlZoomControl, { zoom: htmlZoom, setZoom: setHtmlZoom })
            : null,
        React.createElement("span", { className: "ps-artifact-pane-heading" },
            React.createElement("span", {
                className: "ps-artifact-pane-name",
                title: view.filename,
            }, artifactCardTitle(view.filename) || "Artifact"),
            React.createElement("span", { className: "ps-artifact-pane-type" }, descriptor.type)),
        React.createElement("span", { className: "ps-artifact-pane-actions" },
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn",
                disabled: !view.canPrev,
                onClick: () => step(-1),
                title: "Previous artifact (←)",
                "aria-label": "Previous artifact",
            }, "‹"),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn",
                disabled: !view.canNext,
                onClick: () => step(1),
                title: "Next artifact (→)",
                "aria-label": "Next artifact",
            }, "›"),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn",
                onClick: () => {
                    if (!deepLink) return;
                    copySessionLinkText(deepLink);
                    controller.dispatch({ type: "ui/status", text: ARTIFACT_LINK_COPIED_STATUS });
                },
                disabled: !deepLink,
                title: "Copy a link that reopens this artifact",
                "aria-label": "Copy link",
            }, "🔗"),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn",
                onClick: () => controller.handleCommand(UI_COMMANDS.DOWNLOAD_SELECTED_FILE).catch(() => {}),
                title: "Download",
                "aria-label": "Download",
            }, React.createElement(DownloadGlyph)),
            onToggleMaximized
                ? React.createElement("button", {
                    type: "button",
                    className: "ps-artifact-pane-btn",
                    onClick: onToggleMaximized,
                    title: maximized ? "Back to the reader column (Esc)" : "Full screen — hide chat and sessions",
                    "aria-label": maximized ? "Restore preview" : "Full screen preview",
                }, React.createElement(maximized ? RestoreGlyph : MaximizeGlyph))
                : null,
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn is-close",
                onClick: onClose,
                title: "Close (Esc)",
                "aria-label": "Close artifact",
            }, "✕"))),
    React.createElement("div", { className: "ps-artifact-pane-body" },
        React.createElement(FilesPane, {
            controller, focused: false, previewOnly: true, chromeless: true, theme,
        })));
}

/**
 * The phone's canvas: a LAYER over the content region, not a full screen.
 *
 * It used to be a fixed, full-viewport overlay — the portal header and the
 * toolbar disappeared behind it too, so looking at a drawing meant leaving the
 * app and finding your way back. It now fills exactly the region the Main,
 * Activity and Inspector panes share: top edge under the toolbar, bottom edge
 * at the viewport, edge to edge, no inset. The header and the toolbar (with
 * its Canvas button, the only way in or out — there is no ✕ here) stay put.
 *
 * It is rendered as a SIBLING of that region's content, not inside any pane,
 * because the frame has to outlive every pane: the canvas runs interactive
 * pages, and switching to Inspector and back must not reset a running game.
 *
 * Maximized, it goes truly full-screen: the same element flips from absolute
 * inside the region to fixed over the whole viewport, covering the portal
 * header and the toolbar too. That is a CLASS change on one div and nothing
 * else — the frame is never moved in the DOM, so a game survives the toggle.
 * The thin strip persists in both states; only the right-hand button flips.
 */
function MobileCanvasLayer({ controller, visible = true }) {
    const [maximized, setMaximized] = React.useState(false);
    const toggleMaximized = React.useCallback(() => setMaximized((current) => !current), []);
    // Turning the phone sideways with the canvas showing takes the canvas full
    // screen: in landscape the portal's chrome would leave it a strip. Turning
    // back restores the inset view, unless the person chose full screen.
    const landscape = useMediaQuery(PHONE_LANDSCAPE_MEDIA_QUERY);
    const autoMaximizedRef = React.useRef(false);
    React.useEffect(() => {
        if (!visible) return;
        if (landscape) {
            setMaximized((current) => {
                if (!current) autoMaximizedRef.current = true;
                return true;
            });
        } else if (autoMaximizedRef.current) {
            autoMaximizedRef.current = false;
            setMaximized(false);
        }
    }, [landscape, visible]);
    // A pinch that starts on the canvas's own chrome must not zoom the page
    // (iOS reports a page pinch as gesture events on the top document).
    const layerRef = React.useRef(null);
    React.useEffect(() => {
        const el = layerRef.current;
        if (!el) return undefined;
        const stop = (event) => event.preventDefault();
        el.addEventListener("gesturestart", stop);
        el.addEventListener("gesturechange", stop);
        return () => {
            el.removeEventListener("gesturestart", stop);
            el.removeEventListener("gesturechange", stop);
        };
    }, []);
    // Leaving the canvas drops full-screen, so coming back lands in the inset
    // presentation rather than a takeover the user has to undo before they can
    // reach the toolbar again.
    React.useEffect(() => {
        if (!visible) { setMaximized(false); autoMaximizedRef.current = false; }
    }, [visible]);
    // Kept MOUNTED while hidden: unmounting destroys the sandboxed document,
    // and with it everything the user typed and scrolled. The hidden state is
    // an off-screen transform (see .ps-mobile-canvas-layer.is-hidden), so the
    // frame keeps a real, unchanged box and no settle-reload fires on re-show.
    return React.createElement("div", {
        ref: layerRef,
        className: `ps-mobile-canvas-layer${maximized ? " is-maximized" : ""}${visible ? "" : " is-hidden"}`,
        ...(visible ? {} : { inert: true, "aria-hidden": "true" }),
    },
        React.createElement(CanvasPane, {
            controller, mobile: true, visible, focusOnPromote: true,
            maximized, onToggleMaximized: toggleMaximized,
        }));
}

/**
 * Mobile artifact viewer — a genuine full-viewport overlay, not a pane.
 *
 * Rendered OUTSIDE the workspace and fixed to the viewport, so the portal
 * header, session list and composer are all covered: opening an artifact on a
 * phone should feel like pushing a detail screen, the way a native app does,
 * not like shrinking content into one more box. Desktop never mounts this.
 */
function MobileArtifactOverlay({ controller }) {
    const view = useControllerSelector(controller, (state) => {
        const id = state.files.selectedArtifactId || "";
        const filename = id ? id.slice(id.indexOf("/") + 1) : "";
        return {
            filename,
            origin: state.files.previewOrigin || null,
            canPrev: controller.canStepArtifactPreview(-1),
            canNext: controller.canStepArtifactPreview(1),
        };
    }, shallowEqualObject);

    // Wrap toggle applies to CODE only. Markdown always wraps — prose in a
    // horizontal scroller is unreadable — and its fenced blocks keep their own
    // behavior. Images have nothing to wrap.
    const isCode = Boolean(codeLanguageForArtifact(view.filename))
        || isDiffArtifact(view.filename);
    const [contentWidth, setContentWidth] = React.useState(false);
    React.useEffect(() => { setContentWidth(false); }, [view.filename]);
    // Full screen: the bar and the preview's own header step aside and the
    // file takes the whole screen; one small button in the corner brings
    // them back. Stepping to another file keeps it, closing drops it.
    const [maximized, setMaximized] = React.useState(false);

    const step = React.useCallback((delta) => {
        controller.stepArtifactPreview(delta).catch(() => {});
    }, [controller]);

    return React.createElement("div", { className: `ps-artifact-overlay${maximized ? " is-maximized" : ""}` },
        maximized
            ? React.createElement("button", {
                type: "button",
                className: "ps-artifact-overlay-restore",
                onClick: () => setMaximized(false),
                title: "Show the bar again",
                "aria-label": "Restore preview",
            }, React.createElement(RestoreGlyph))
            : null,
        maximized ? null : React.createElement("header", { className: "ps-artifact-overlay-bar" },
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-overlay-btn",
                onClick: () => controller.closeArtifactPreview().catch(() => {}),
                "aria-label": view.origin === "chat" ? "Close, back to chat" : "Close, back to artifacts",
            }, "✕"),
            React.createElement("span", { className: "ps-artifact-overlay-title" }, view.filename || "Artifact"),
            isCode
                ? React.createElement("button", {
                    type: "button",
                    className: `ps-artifact-overlay-btn${contentWidth ? " is-active" : ""}`,
                    onClick: () => setContentWidth((v) => !v),
                    "aria-label": contentWidth ? "Wrap lines" : "Show full lines",
                    title: contentWidth ? "Wrap to screen width" : "Full line width (scroll horizontally)",
                }, contentWidth ? "⇥" : "↔")
                : null,
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-overlay-btn",
                disabled: !view.canPrev,
                onClick: () => step(-1),
                "aria-label": "Previous artifact",
            }, "‹"),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-overlay-btn",
                disabled: !view.canNext,
                onClick: () => step(1),
                "aria-label": "Next artifact",
            }, "›"),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-overlay-btn",
                onClick: () => setMaximized(true),
                title: "Full screen — hide this bar",
                "aria-label": "Full screen preview",
            }, React.createElement(MaximizeGlyph))),
        // No swipe handlers: horizontal drag belongs to the content, so a wide
        // code line can be scrolled without also changing which file you are on.
        React.createElement("div", {
            className: `ps-artifact-overlay-body${contentWidth ? " is-content-width" : ""}`,
        }, React.createElement(FilesPane, {
            controller, focused: true, mobile: true, previewOnly: true, nativeScroll: true, chromeless: maximized,
        })));
}

// How much visual-viewport height must vanish before we call it a keyboard.
// Smaller drops (URL-bar churn, iOS toolbars settling) stay under this.
const KEYBOARD_TAKEOVER_MIN_SHRINK_PX = 140;

/**
 * Pure decision for the keyboard takeover, split out for tests. Returns the
 * next {baseline, takeover}. The keyboard signal is a visual-viewport height
 * drop from the tallest height seen at the current width; a width change is
 * a rotation and resets the baseline. window.innerHeight is NOT a usable
 * baseline: Android's interactive-widget=resizes-content shrinks it together
 * with the keyboard, which would read as "no shrink".
 */
export function evaluateKeyboardTakeover(baseline, viewportWidth, viewportHeight, composerFocused) {
    let nextBaseline = baseline;
    if (!baseline || Math.abs(viewportWidth - baseline.width) > 2) {
        nextBaseline = { width: viewportWidth, height: viewportHeight };
    } else if (viewportHeight > baseline.height) {
        nextBaseline = { width: baseline.width, height: viewportHeight };
    }
    const shrunk = viewportHeight <= nextBaseline.height - KEYBOARD_TAKEOVER_MIN_SHRINK_PX;
    return { baseline: nextBaseline, takeover: shrunk && composerFocused };
}

/**
 * Re-align iOS WebKit native UIKit caret (UITextSelectionView, WebKit Bugs
 * 179927 / 181821) after keyboard takeover or fixed-shell viewport shifts,
 * without blurring, mutating value, or collapsing the user selection.
 *
 * For non-empty text, a 1-char setSelectionRange nudge forces WebKit's
 * FrameSelection to emit a fresh caretRect to UIKit while restoring the exact
 * (start, end, direction). For empty text (len === 0), there is no distinct
 * offset to move to without mutating value or blurring; alignment there relies
 * on reconciled viewport geometry and synchronous useLayoutEffect takeover,
 * backed by a layout read and selection reaffirmation.
 */
export function resyncComposerCaret(element, { isComposing = false, focusSelector = ".ps-prompt-input" } = {}) {
    if (!element || element.disabled) return false;
    if (typeof document !== "undefined" && document.activeElement !== element) return false;
    if (focusSelector && typeof element.matches === "function" && !element.matches(focusSelector)) return false;

    const prevScrollTop = element.scrollTop;
    const prevScrollLeft = element.scrollLeft;

    void element.offsetHeight;

    if (!isComposing && typeof element.setSelectionRange === "function") {
        const start = typeof element.selectionStart === "number" ? element.selectionStart : 0;
        const end = typeof element.selectionEnd === "number" ? element.selectionEnd : start;
        const dir = element.selectionDirection || "none";
        const len = typeof element.value === "string" ? element.value.length : 0;
        try {
            if (len === 0) {
                element.setSelectionRange(0, 0, dir);
            } else if (start !== end) {
                const nudgeEnd = end > start ? end - 1 : end;
                element.setSelectionRange(start, nudgeEnd, dir);
                element.setSelectionRange(start, end, dir);
            } else {
                const alt = start > 0 ? start - 1 : 1;
                element.setSelectionRange(alt, alt, dir);
                element.setSelectionRange(start, end, dir);
            }
        } catch {
            // Non-selectable control or detached element.
        }
    }

    if (typeof prevScrollTop === "number") element.scrollTop = prevScrollTop;
    if (typeof prevScrollLeft === "number") element.scrollLeft = prevScrollLeft;
    return true;
}

// Single shared IME composition tracker used by both App and PilotSwarmWebApp.
// Skipped caret resyncs during composition replay once compositionend fires;
// focusout resets state so a missed compositionend cannot wedge the tracker.
let activeComposerCompositionCount = 0;
let pendingCaretResyncSelector = null;
let compositionTrackerRefCount = 0;
let compositionTrackerTarget = null;

function handleComposerCompositionStart() {
    activeComposerCompositionCount += 1;
}

function handleComposerCompositionEnd() {
    activeComposerCompositionCount = Math.max(0, activeComposerCompositionCount - 1);
    if (activeComposerCompositionCount === 0 && pendingCaretResyncSelector) {
        const focusSelector = pendingCaretResyncSelector;
        pendingCaretResyncSelector = null;
        if (typeof document !== "undefined") {
            resyncComposerCaret(document.activeElement, { isComposing: false, focusSelector });
        }
    }
}

function handleComposerCompositionFocusOut() {
    activeComposerCompositionCount = 0;
    pendingCaretResyncSelector = null;
}

export function attachComposerCompositionTracker(win = typeof window !== "undefined" ? window : null) {
    if (!win || typeof win.addEventListener !== "function") return () => {};
    if (compositionTrackerRefCount === 0) {
        compositionTrackerTarget = win;
        win.addEventListener("compositionstart", handleComposerCompositionStart, true);
        win.addEventListener("compositionend", handleComposerCompositionEnd, true);
        win.addEventListener("focusout", handleComposerCompositionFocusOut, true);
    }
    compositionTrackerRefCount += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        compositionTrackerRefCount = Math.max(0, compositionTrackerRefCount - 1);
        if (compositionTrackerRefCount === 0 && compositionTrackerTarget) {
            compositionTrackerTarget.removeEventListener("compositionstart", handleComposerCompositionStart, true);
            compositionTrackerTarget.removeEventListener("compositionend", handleComposerCompositionEnd, true);
            compositionTrackerTarget.removeEventListener("focusout", handleComposerCompositionFocusOut, true);
            compositionTrackerTarget = null;
            activeComposerCompositionCount = 0;
            pendingCaretResyncSelector = null;
        }
    };
}

export function requestComposerCaretResync(element, { focusSelector = ".ps-prompt-input" } = {}) {
    if (activeComposerCompositionCount > 0) {
        if (
            element
            && !element.disabled
            && (typeof document === "undefined" || document.activeElement === element)
            && (!focusSelector || typeof element.matches !== "function" || element.matches(focusSelector))
        ) {
            pendingCaretResyncSelector = focusSelector;
        }
        return resyncComposerCaret(element, { isComposing: true, focusSelector });
    }
    pendingCaretResyncSelector = null;
    return resyncComposerCaret(element, { isComposing: false, focusSelector });
}

/**
 * True while the on-screen keyboard is up AND a matching control has focus.
 * Both conditions matter: height alone would fire for a modal's text field
 * and collapse the workspace behind the modal; focus alone would fire for
 * hardware keyboards that shrink nothing. State-driven on the keyboard
 * itself, so it reverts the moment the keyboard goes away — including the
 * iOS swipe-dismiss that closes the keyboard without blurring the input.
 */

function useKeyboardTakeover(enabled, focusSelector = ".ps-prompt-input") {
    const [takeover, setTakeover] = React.useState(false);
    React.useLayoutEffect(() => {
        if (!enabled || typeof window === "undefined" || !window.visualViewport) {
            setTakeover(false);
            return undefined;
        }
        const viewport = window.visualViewport;
        let baseline = { width: viewport.width, height: viewport.height };
        let frame = 0;
        const evaluate = () => {
            if (frame) {
                cancelAnimationFrame(frame);
                frame = 0;
            }
            const composerFocused = Boolean(document.activeElement?.matches?.(focusSelector));
            const next = evaluateKeyboardTakeover(baseline, viewport.width, viewport.height, composerFocused);
            baseline = next.baseline;
            setTakeover(next.takeover);
        };
        // focusout fires while activeElement is mid-transition; defer only it.
        const scheduleFocusOut = () => { if (!frame) frame = requestAnimationFrame(evaluate); };
        evaluate();
        viewport.addEventListener("resize", evaluate);
        window.addEventListener("resize", evaluate);
        window.addEventListener("focusin", evaluate);
        window.addEventListener("focusout", scheduleFocusOut);
        return () => {
            if (frame) cancelAnimationFrame(frame);
            viewport.removeEventListener("resize", evaluate);
            window.removeEventListener("resize", evaluate);
            window.removeEventListener("focusin", evaluate);
            window.removeEventListener("focusout", scheduleFocusOut);
        };
    }, [enabled, focusSelector]);
    return enabled ? takeover : false;
}

/**
 * The phone's Main pane, in one of three layouts cycled by the Main toolbar
 * button: split (sessions + chat), chat only, sessions only (list + the
 * detail sub-panel). This replaced chat-focus mode, which was a second way to
 * say "chat only" with its own chrome and its own exit.
 */
/**
 * The phone's Main pane: the chat takes the whole height, and the session list
 * slides over it from the left when the toolbar's list button opens it.
 *
 * The list stays mounted while closed, so it keeps its scroll position and
 * search between openings. Picking a session closes it; a folder row only
 * opens or closes the folder, and multi-select taps only select.
 */
function MobileWorkspace({ controller, onEnterZen, sessionsOpen = false, onCloseSessions = null }) {
    const close = () => { if (onCloseSessions) onCloseSessions(); };
    React.useEffect(() => {
        if (!sessionsOpen) return undefined;
        const onKey = (event) => {
            // A search box or dialog inside the list answers Escape first.
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (event.target instanceof Element && event.target.closest("input, textarea, dialog")) return;
            close();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });
    return React.createElement("div", { className: "ps-mobile-workspace is-chat-only has-session-slideover" },
        React.createElement("div", { className: "ps-mobile-chat-pane", ...(sessionsOpen ? { inert: true } : {}) },
            React.createElement(ChatPane, { controller, mobile: true, fullWidth: true, onEnterZen })),
        React.createElement("div", {
            className: `ps-mobile-session-backdrop${sessionsOpen ? " is-open" : ""}`,
            "aria-hidden": "true",
            onClick: close,
        }),
        React.createElement("div", {
            className: `ps-mobile-session-slideover${sessionsOpen ? " is-open" : ""}`,
            ...(sessionsOpen ? {} : { inert: true, "aria-hidden": "true" }),
            onClick: (event) => {
                const row = event.target instanceof Element && event.target.closest(".ps-session-list-button[data-session-id]");
                // A folder or a Terminated row opens and closes in place: that is not a pick (Plan 3, R11).
                if (!row || row.dataset.groupRow === "1" || row.dataset.terminatedRow === "1") return;
                if (controller.getState().sessions?.selectMode) return;
                // A tap on the already-open parent folds its sub-agents (the
                // list's own behaviour); that is not a pick.
                if (row.getAttribute("aria-selected") === "true" && row.querySelector(".ps-session-row-disclosure")) return;
                close();
            },
        },
            React.createElement(SessionPane, {
                controller,
                panelClassName: "ps-mobile-session-pane",
                showDetailBox: true,
                rowDisclosure: true,
                actions: React.createElement(IconButton, {
                    className: "ps-mini-button",
                    icon: React.createElement(FunnelGlyph),
                    label: "Filter sessions",
                    onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_SESSION_FILTER).catch(() => {}),
                }),
            })));
}

/** Frame-and-easel glyph for the Canvas toggle. */
function CanvasGlyph() {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 16, height: 16, "aria-hidden": "true" },
        React.createElement("rect", { x: 2.5, y: 3.5, width: 15, height: 11, rx: 1.5, ...stroke }),
        React.createElement("path", { d: "M5.5 11.5l3-3.5 2.5 2.5 3.5-4", ...stroke }),
        React.createElement("path", { d: "M7 17.5h6M10 14.5v3", ...stroke }));
}

/**
 * Diagnostics: a bug, for "debug".
 *
 * Not a cog — the admin console owns that — and not sliders, which the filter
 * funnel is already close enough to.
 */
function DiagnosticsGlyph() {
    // Bigger than its neighbours on purpose, and drawn heavier. A bug is a
    // busier shape than a funnel or a cog: at 16px with hairline legs it
    // collapsed into a smudge, so it takes 20px and a thicker stroke to read
    // as the same visual weight.
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 20, height: 20, "aria-hidden": "true" },
        // Shell, with the seam that says beetle rather than pill.
        React.createElement("path", { d: "M6.2 8.6a3.8 3.8 0 0 1 7.6 0v2.9a3.8 3.8 0 0 1-7.6 0z", ...stroke }),
        React.createElement("path", { d: "M6.2 10.3h7.6", ...stroke }),
        // Head and antennae.
        React.createElement("path", { d: "M7.6 6.5a2.4 2.4 0 0 1 4.8 0", ...stroke }),
        React.createElement("path", { d: "M8 4.4 6.9 2.9M12 4.4l1.1-1.5", ...stroke }),
        // Legs: three a side, the outer two angled so the silhouette reads.
        React.createElement("path", { d: "M6.3 8.6 3.8 7.4M6.2 10.6H3.6M6.3 12.6 3.8 13.9", ...stroke }),
        React.createElement("path", { d: "M13.7 8.6 16.2 7.4M13.8 10.6h2.6M13.7 12.6l2.5 1.3", ...stroke }));
}

/**
 * The canvas marker on a session row.
 *
 * Two states, and they must be tellable apart at a glance in a dense list:
 *   "canvas"  outline only — a canvas exists here
 *   "unseen"  outline plus a filled dot — it changed since you last looked
 *
 * Shape carries the meaning, not colour alone: the dot is visible in either
 * theme and to a reader who cannot separate the two hues.
 */
function SessionCanvasMark({ mark }) {
    if (mark !== "canvas" && mark !== "unseen") return null;
    const unseen = mark === "unseen";
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("span", {
        className: `ps-session-canvas-mark${unseen ? " is-unseen" : ""}`,
        title: unseen ? "Canvas updated since you last viewed it" : "This session has a canvas",
        "aria-label": unseen ? "Canvas updated" : "Has a canvas",
        role: "img",
    },
    React.createElement("svg", { viewBox: "0 0 16 16", width: 12, height: 12, "aria-hidden": "true" },
        React.createElement("rect", { x: 1.6, y: 2.6, width: 12.8, height: 9.2, rx: 1.4, ...stroke }),
        React.createElement("path", { d: "M6 14.4h4", ...stroke }),
        unseen
            ? React.createElement("circle", { cx: 12.4, cy: 4.6, r: 2.4, fill: "currentColor", stroke: "none" })
            : null));
}

/** Chain-link glyph for the canvas share button. */
function CanvasLinkGlyph() {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 14, height: 14, "aria-hidden": "true" },
        React.createElement("path", { d: "M8.5 11.5l3-3", ...stroke }),
        React.createElement("path", { d: "M7 13l-1.8 1.8a2.8 2.8 0 01-4-4l3-3a2.8 2.8 0 014 0", ...stroke }),
        React.createElement("path", { d: "M13 7l1.8-1.8a2.8 2.8 0 014 4l-3 3a2.8 2.8 0 01-4 0", ...stroke }));
}

/**
 * The canvas share dialog: two audiences, one live public token.
 *
 * - Session access: a plain deep link; portal sign-in + the existing
 *   visibility check do the authz. Always available.
 * - Anyone with link: the ONE public view token for this canvas. Created
 *   on demand, RESET rotates it (the old link dies instantly), Remove
 *   returns to unlinked. The raw token appears exactly once, right after
 *   mint — the server stores only its hash.
 *
 * Link management is a session:manage operation server-side; anyone else
 * sees the server's refusal inline.
 */
// Tab labels name the AUDIENCE, not the mechanism — the sharer is choosing
// who should be able to open this, not which token scheme to use.
const CANVAS_SHARE_TABS = [
    { id: "session", label: "Session access" },
    { id: "public", label: "Anyone with link" },
];

function CanvasShareDialog({ controller, sessionId, slot, onClose, sharingState = null }) {
    // A public link is a share: refused (and never requested) unless the session's sharing decision is allowed.
    // Removing an existing link stays open.
    // The caller passes publicLinkSharingState: a session that acts with its owner's sign-in has no public link.
    const linkBlocked = Boolean(sharingState) && sharingState.state !== "allowed";
    const linkNoteId = `ps-canvas-share-policy-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "")}`;
    const [info, setInfo] = React.useState(null);        // { exists, createdAt } | null while loading
    const [freshLink, setFreshLink] = React.useState(null); // the just-minted URL, shown once
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [copied, setCopied] = React.useState("");

    // Which kind of link the dialog is showing. Two tabs rather than two
    // stacked sections: the choice between "people who already have session
    // access" and "anyone holding this token" is the decision the sharer is
    // making, and stacking them put a destructive Reset next to an innocuous
    // deep link. Mirrors the Manage-session dialog's General/Access tabs.
    const [tab, setTab] = React.useState("session");
    // The canvas KV write policy (interactive-canvas-apps Part D): who may
    // write the app's shared state. null = not loaded / not supported.
    const [kvPolicy, setKvPolicy] = React.useState(null);
    // Who the VIEWER is on this canvas. Only an owner or an admin may change
    // the policy, so the control is disabled for everyone else rather than
    // letting them pick a value and then showing a refusal.
    const [kvMe, setKvMe] = React.useState(null);
    // Off by default: every link this dialog has ever produced opened the full
    // workspace, and a share option that silently changed that for existing
    // habits would be a surprise. Checked, the link carries `show_chrome=false`
    // and lands on the canvas alone.
    //
    // Presentation only. It hides the portal header; it does NOT make the
    // canvas read-only, because a query parameter is not a permission — the
    // recipient can simply delete it. What a viewer may change inside the app
    // stays governed by the KV policy below, and the strip is worded so it
    // never implies otherwise.
    const [hideChrome, setHideChrome] = React.useState(false);
    const transport = controller.transport;
    const sessionLink = `${window.location.origin}/?session=${encodeURIComponent(sessionId)}&view=canvas&slot=${slot}&max=1${hideChrome ? "&show_chrome=false" : ""}`;
    // The token variants all resolve the same hashed row: one token, N doors,
    // single-switch revocation whichever door the bearer uses.
    const linkRows = (url, keyPrefix) => React.createElement(MultiOriginLinkRows, {
        url, keyPrefix, copied, onCopy: copy,
    });

    const refresh = React.useCallback(() => {
        transport.getCanvasShareLink?.(sessionId, slot)
            .then((state) => setInfo(state || { exists: false }))
            .catch((err) => { setInfo({ exists: false }); setError(err?.message || String(err)); });
        if (typeof transport.readCanvasKv === "function") {
            transport.readCanvasKv(sessionId, slot, { limit: 1 })
                .then((read) => { setKvPolicy(read?.policy || "owner"); setKvMe(read?.me || null); })
                .catch(() => { setKvPolicy(null); setKvMe(null); });
        }
    }, [transport, sessionId, slot]);
    React.useEffect(() => { refresh(); }, [refresh]);

    const canSetKvPolicy = kvMe?.relation === "owner" || kvMe?.relation === "admin";

    const setPolicy = (value) => {
        setBusy(true); setError("");
        transport.setCanvasKvAccess(sessionId, slot, value)
            .then(() => setKvPolicy(value))
            .catch((err) => setError(err?.message || String(err)))
            .finally(() => setBusy(false));
    };

    const copy = (label, text) => {
        navigator.clipboard?.writeText(text)
            .then(() => { setCopied(label); window.setTimeout(() => setCopied(""), 1500); })
            .catch(() => setError("Could not reach the clipboard — copy the link manually."));
    };

    const mint = (isReset) => {
        if (linkBlocked) return;
        setBusy(true); setError("");
        transport.resetCanvasShareLink(sessionId, slot)
            .then(({ token }) => {
                setFreshLink(`${window.location.origin}/?canvasShare=${encodeURIComponent(token)}`);
                setInfo({ exists: true });
            })
            .catch(async (err) => {
                if (err?.code === SHARING_DISABLED_BY_IDENTITY_POLICY) await controller.applySharingRefusal?.(sessionId, err);
                setError(err?.code === SHARING_DISABLED_BY_IDENTITY_POLICY ? (err.sharing?.reason || err.message) : (err?.message || String(err)));
            })
            .finally(() => setBusy(false));
        void isReset;
    };

    const remove = () => {
        setBusy(true); setError("");
        transport.removeCanvasShareLink(sessionId, slot)
            .then(() => { setFreshLink(null); setInfo({ exists: false }); })
            .catch((err) => setError(err?.message || String(err)))
            .finally(() => setBusy(false));
    };

    const overlay = React.createElement("div", { className: "ps-canvas-share-overlay", onClick: onClose },
        React.createElement("div", { className: "ps-canvas-share-dialog", onClick: (e) => e.stopPropagation(), role: "dialog", "aria-label": "Share canvas" },
            React.createElement("div", { className: "ps-canvas-share-title" },
                React.createElement("span", { className: "ps-canvas-share-title-text" }, "Share this canvas"),
                React.createElement("button", { type: "button", className: "ps-mini-button", onClick: onClose, "aria-label": "Close" }, "✕")),

            React.createElement("div", { className: "ps-manage-tabs", role: "tablist" },
                CANVAS_SHARE_TABS.map((t) => React.createElement("button", {
                    key: t.id,
                    type: "button",
                    role: "tab",
                    "aria-selected": tab === t.id ? "true" : "false",
                    className: `ps-manage-tab${tab === t.id ? " is-active" : ""}`,
                    onClick: () => setTab(t.id),
                }, t.label))),

            // Both panels are always rendered, stacked in one grid cell, with
            // the inactive one held at visibility:hidden. It still occupies
            // its space, so the dialog is always as tall as the TALLER tab and
            // switching tabs never resizes the box. Sizing this way (rather
            // than a min-height guess) also stays correct when the panels grow:
            // one link box on a single-origin deployment, two plus Copy all on
            // a multi-origin one. visibility:hidden also takes the hidden
            // panel's inputs and buttons out of the tab order and the
            // accessibility tree, so nothing offscreen is reachable.
            React.createElement("div", { className: "ps-canvas-share-panels" },
                React.createElement("div", {
                    className: `ps-canvas-share-panel${tab === "session" ? " is-active" : ""}`,
                    role: "tabpanel", "aria-hidden": tab === "session" ? undefined : "true",
                },
                    React.createElement("div", { className: "ps-canvas-share-sub" }, "Opens the portal signed in, canvas full screen. Session visibility rules apply."),
                    linkRows(sessionLink, "session"),
                    React.createElement("label", { className: "ps-canvas-share-check" },
                        React.createElement("input", {
                            type: "checkbox",
                            checked: hideChrome,
                            onChange: (event) => setHideChrome(event.target.checked),
                        }),
                        "Hide page chrome"),
                    // Who may WRITE the app's shared state. Stated in words:
                    // "readers" reaches everyone the session is read-shared
                    // with, which a dialog that only says "link" hides.
                    kvPolicy !== null
                        ? React.createElement("div", { className: "ps-canvas-share-policy" },
                            React.createElement("label", { className: "ps-canvas-share-sub", htmlFor: "ps-canvas-kv-policy" }, "Who can edit inside this app"),
                            React.createElement("select", {
                                id: "ps-canvas-kv-policy",
                                className: "ps-canvas-slot-select",
                                value: kvPolicy,
                                disabled: busy || !canSetKvPolicy,
                                onChange: (event) => setPolicy(event.target.value),
                            },
                                React.createElement("option", { value: "owner" }, "Only people who can edit the session"),
                                React.createElement("option", { value: "readers" }, "Anyone who can open the session"),
                                React.createElement("option", { value: "link" }, "Anyone who can open the session, plus link viewers")),
                            React.createElement("div", { className: "ps-canvas-share-sub" },
                                kvPolicy === "owner"
                                    ? "You, admins, and anyone you shared the session with as “write”. People with view-only access can watch the app but not change anything in it."
                                    : kvPolicy === "link"
                                        ? "Your view-only people can edit inside the app. Anyone holding the share link can watch it — link holders can never edit."
                                        : "Adds your view-only people: they can edit inside the app. It does not let them message the agent."),
                            canSetKvPolicy
                                ? null
                                : React.createElement("div", { className: "ps-canvas-share-sub" },
                                    "Only the session owner or an admin can change this."))
                        : null),
                React.createElement("div", {
                    className: `ps-canvas-share-panel${tab === "public" ? " is-active" : ""}`,
                    role: "tabpanel", "aria-hidden": tab === "public" ? undefined : "true",
                },
                    React.createElement("div", { className: "ps-canvas-share-sub" },
                        "View only, live, no sign-in. One link at a time — resetting makes the previous link stop working immediately."),
                    info === null
                        ? React.createElement("div", { className: "ps-canvas-share-sub" }, "Checking…")
                        : freshLink
                            ? React.createElement(React.Fragment, null,
                                linkRows(freshLink, "public"),
                                React.createElement("div", { className: "ps-canvas-share-sub is-warn" },
                                    "Copy it now — the link is shown only this once."))
                            : info.exists
                                ? React.createElement("div", { className: "ps-canvas-share-sub" },
                                    `A link exists${info.createdAt ? ` (created ${new Date(info.createdAt).toLocaleString()})` : ""}. For safety it cannot be re-shown — Reset to get a new one.`)
                                : React.createElement("div", { className: "ps-canvas-share-sub" }, "No public link yet."),
                    linkBlocked ? React.createElement(SharingPolicyNote, { id: linkNoteId, reason: sharingState.reason }) : null,
                    React.createElement("div", { className: "ps-canvas-share-actions" },
                        React.createElement("span", { className: "ps-canvas-share-blocked", ...(linkBlocked ? { title: sharingState.reason } : {}) },
                            React.createElement("button", { type: "button", className: "ps-mini-button", disabled: busy || linkBlocked,
                                ...(linkBlocked ? { "aria-describedby": linkNoteId, title: sharingState.reason } : { onClick: () => mint(info?.exists) }) },
                                info?.exists ? "Reset link" : "Create link")),
                        info?.exists
                            ? React.createElement("button", { type: "button", className: "ps-mini-button", disabled: busy, onClick: remove }, "Remove link")
                            : null))),
            error ? React.createElement("div", { className: "ps-canvas-share-error" }, error) : null));

    // CanvasPane lives inside `.ps-canvas-layer`, which is a z-indexed
    // stacking context below the pane resizers. A fixed overlay left inside
    // that tree cannot out-rank a sibling resizer regardless of its own
    // z-index, so the divider used to paint straight through this dialog.
    // Put viewport chrome at the document root; React keeps context and event
    // bubbling intact across the portal.
    return typeof document !== "undefined" && document.body
        ? createPortal(overlay, document.body)
        : overlay;
}

/**
 * The canvas slot controls: a dropdown when the session has more than one
 * drawn canvas, plus prev/next arrows. Hidden entirely with one canvas —
 * the common case stays exactly as it always looked. Slot state is
 * ui.canvasSlot (in-memory; the selector clamps to a drawn slot).
 */
function CanvasSlotControls({ controller, view, compact = false }) {
    const slots = Array.isArray(view.slots) ? view.slots : [];
    if (slots.length <= 1) return null;
    const order = slots.map((s2) => s2.slot);
    const at = Math.max(0, order.indexOf(view.slot));
    const go = (delta) => {
        const next = order[(at + delta + order.length) % order.length];
        controller.dispatch({ type: "ui/canvasSlot", slot: next });
    };
    const labelFor = (s2) => (s2.name ? s2.name : `canvas ${s2.slot}`) + (s2.unseen ? " •" : "");
    return React.createElement("span", { className: `ps-canvas-slot-controls${compact ? " is-compact" : ""}` },
        React.createElement("button", {
            type: "button", className: "ps-artifact-pane-btn",
            onClick: () => go(-1), title: "Previous canvas", "aria-label": "Previous canvas",
        }, "\u2039"),
        React.createElement("span", { className: "ps-canvas-slot-picker" },
            React.createElement("select", {
                className: "ps-canvas-slot-select",
                value: view.slot,
                onChange: (e) => controller.dispatch({ type: "ui/canvasSlot", slot: Number(e.target.value) }),
                "aria-label": "Choose canvas",
                title: `Choose canvas: ${labelFor(slots[at])}`,
            }, slots.map((s2) => React.createElement("option", { key: s2.slot, value: s2.slot }, labelFor(s2)))),
            React.createElement("span", { className: "ps-canvas-slot-chevron", "aria-hidden": "true" }, "\u2304")),
        React.createElement("button", {
            type: "button", className: "ps-artifact-pane-btn",
            onClick: () => go(1), title: "Next canvas", "aria-label": "Next canvas",
        }, "\u203a"));
}

/** Zen: a narrow chat rail beside a wide canvas. */
function ZenGlyph() {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 15, height: 15, "aria-hidden": "true" },
        React.createElement("rect", { x: 2.2, y: 3.4, width: 3.6, height: 13.2, rx: 1, ...stroke }),
        React.createElement("rect", { x: 8.2, y: 3.4, width: 9.6, height: 13.2, rx: 1, ...stroke }));
}

/** Corners pushing OUT — take the whole screen. */
function MaximizeGlyph() {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 13, height: 13, "aria-hidden": "true" },
        React.createElement("path", { d: "M8 3H3v5M12 3h5v5M12 17h5v-5M8 17H3v-5", ...stroke }));
}

/** Three dots: the canvas controls, folded away. */
function MoreGlyph() {
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 15, height: 15, "aria-hidden": "true" },
        [5, 10, 15].map((cx) => React.createElement("circle", { key: cx, cx, cy: 10, r: 1.7, fill: "currentColor" })));
}

// A phone held sideways shows a full-screen canvas edge to edge. Its
// controls fold into one small button in the corner, so they do not sit on
// the page's own top bar; a tap opens them, and they fold again after a few
// seconds without a touch.
const CANVAS_PILL_FOLD_MS = 4000;

/** Corners pulling IN — back to the canvas inset in the content region. */
function RestoreGlyph() {
    const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };
    return React.createElement("svg", { viewBox: "0 0 20 20", width: 13, height: 13, "aria-hidden": "true" },
        React.createElement("path", { d: "M3 8h5V3M17 8h-5V3M17 12h-5v5M3 12h5v5", ...stroke }));
}

/**
 * Double-buffered canvas frame with PER-REVISION blob URLs.
 *
 * Deliberately not the artifact preview panel: that component nulls its frame
 * URL when its fetch key changes (right for a DIFFERENT document, a blank
 * flash for a redraw of the same one) and shares one URL between live and
 * staging frames. Here each fetched revision owns its URL; the replacement
 * loads hidden-but-painted behind the live frame and is promoted on load, so
 * a live redraw is a composite swap of something already drawn.
 */
// canvas-ws: the calls a page may make from the staging frame (reads), the
// ones that change files, and the fields a call may carry to the server.
const CANVAS_WS_READS = new Set(["info", "list", "stat", "read"]);
const CANVAS_WS_CHANGES = new Set(["write", "mkdir", "move", "delete", "run"]);
const CANVAS_WS_FIELDS = ["path", "toPath", "contentBase64", "ifMatch", "recursive", "createParents", "command", "params"];

// A canvas whose policy renders gets the scripted frame. Any other canvas (its session not loaded or with no known
// identity mode, or a user session without canvas-scripts permission) is shown as source text.
function CanvasFrame(props) {
    const { controller, sessionId } = props;
    const policy = useControllerSelector(controller, (state) => canvasFramePolicy(state?.sessions?.byId?.[sessionId], state?.ui));
    return policy.rendered ? React.createElement(ScriptedCanvasFrame, { ...props, framePolicy: policy }) : React.createElement(IdentityCanvasSource, props);
}

/**
 * A canvas whose policy does not render, as page source text. No frame, object URL, bridge or KV subscription: each
 * revision and each data tick reads the stored document again and shows it as text (React text nodes), so it is never
 * parsed as HTML. The notice is the policy's.
 */
function IdentityCanvasSource({ controller, sessionId, slot = 1, latestRev, visible = true, dataRev = 0 }) {
    // The text with the canvas it came from: after a switch, another session's text is never shown.
    const canvasKey = `${sessionId}:${slot}`;
    const [loaded, setLoaded] = React.useState(null);
    const text = loaded?.canvasKey === canvasKey ? loaded.text : null;
    const [error, setError] = React.useState(null);
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const notice = useControllerSelector(controller, (state) => canvasFramePolicy(state?.sessions?.byId?.[sessionId], state?.ui).notice);
    React.useEffect(() => {
        setError(null);
        const downloadResponse = controller?.transport?.api?.downloadArtifactResponse;
        if (!controller || !sessionId || !latestRev) return undefined;
        if (typeof downloadResponse !== "function") { setError("artifact download unavailable"); return undefined; }
        let cancelled = false;
        downloadResponse.call(controller.transport.api, sessionId, slot <= 1 ? "canvas.html" : `canvas${slot}.html`)
            .then(async (response) => {
                if (!response?.ok) throw new Error(`download failed (${response?.status})`);
                return response.text();
            })
            .then((value) => {
                if (cancelled) return;
                setLoaded({ canvasKey, text: value });
                if (visible) {
                    controller.dispatch({ type: "canvas/viewed", sessionId, slot, rev: latestRev, ...(dataRev ? { dataRev } : {}) });
                }
            })
            .catch((err) => { if (!cancelled) setError(err?.message || String(err)); });
        return () => { cancelled = true; };
        // visible is read at load time only; the effect below files the receipt when the pane is shown later.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [controller, sessionId, slot, latestRev, dataRev]);
    React.useEffect(() => {
        if (visible && text != null && controller && sessionId) {
            controller.dispatch({ type: "canvas/viewed", sessionId, slot, rev: latestRev, ...(dataRev ? { dataRev } : {}) });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible]);
    if (error) {
        return React.createElement("div", { className: "ps-canvas-load-error", role: "status" },
            React.createElement("span", null, `Could not load the canvas source: ${error}`));
    }
    if (text == null) {
        return React.createElement("div", { className: "ps-html-preview-status" }, React.createElement("p", null, "Loading canvas source…"));
    }
    return React.createElement(HtmlSourceText, { text, theme, notice });
}

const SCRIPTED_FRAME_POLICY = canvasFramePolicy({ identityMode: "default" });

function ScriptedCanvasFrame({ controller, sessionId, slot = 1, latestRev, zoom, visible = true, focusOnPromote = false, dataRev = 0, dataPayload = null, dataPatch = null, onPanelKey = null, framePolicy = SCRIPTED_FRAME_POLICY }) {
    const panelKeyRef = React.useRef(onPanelKey); panelKeyRef.current = onPanelKey;
    const panelKeys = Boolean(onPanelKey);
    const [live, setLive] = React.useState(null);       // { url, rev }
    const [staging, setStaging] = React.useState(null); // { url, rev }
    const [loadError, setLoadError] = React.useState(null); // { rev }
    const [retryTick, setRetryTick] = React.useState(0);
    // The live frame loaded another document: the page followed a link, so
    // what is in the frame now is not the drawn canvas. It gets nothing from
    // the bridges below until the canvas is loaded again.
    const [leftPage, setLeftPage] = React.useState(false);
    React.useEffect(() => { setLeftPage(false); }, [live?.url]);
    // Blob URLs tracked in a ref so cleanup can revoke directly — setState
    // updaters are neither a reliable post-unmount hook nor a pure place for
    // side effects (StrictMode double-invokes them).
    const urlsRef = React.useRef({ live: null, staging: null });
    const autoRetryRef = React.useRef({ rev: 0, used: false });
    const hostRef = React.useRef(null);
    const liveIframeElRef = React.useRef(null);
    // The staging frame's element, so the KV bridge can answer a page's
    // `ready` posted at script time (before promote). See the bridge below.
    const stagingIframeElRef = React.useRef(null);
    // canvas-ws: the page windows that asked to watch, and a download in flight.
    const canvasWatchersRef = React.useRef(new WeakSet());
    // Review CANVAS-1: each canvas document's answer port (CANVAS_ANSWER_PORT), by the frame window it was handed from.
    // Answers and later events go through it, so they reach that document only, never a page the frame moved to.
    const answerPortsRef = React.useRef(new WeakMap());
    const postToCanvas = React.useCallback((frameWindow, message) => {
        const port = answerPortsRef.current.get(frameWindow);
        if (port) {
            try { port.postMessage({ data: message, origin: window.location.origin }); } catch { /* the document is gone */ }
            return;
        }
        try { frameWindow.postMessage(message, "*"); } catch { /* frame mid-teardown */ }
    }, []);
    const canvasDownloadRef = React.useRef(false);
    // canvas-artifact: the page windows that watch the session's artifacts, each while it is the live canvas document.
    const artifactWatches = React.useMemo(() => createCanvasArtifactWatches({
        controller,
        sessionId,
        post: postToCanvas,
        isCurrent: (frameWindow) => {
            const el = liveIframeElRef.current;
            return Boolean(el && el.contentWindow === frameWindow && !el.dataset.leftPage);
        },
    }), [controller, sessionId, postToCanvas]);
    React.useEffect(() => () => artifactWatches.releaseAll(), [artifactWatches]);
    // canvas-ws: why the server refused this app's manifest, shown until a redraw.
    // A page shows only its own guess; the owner needs the real reason.
    const [brokenManifest, setBrokenManifest] = React.useState(null);
    // A dismissed notice stays dismissed for this revision: the page's
    // reads that are still in flight report the same reason again.
    const dismissedManifestRef = React.useRef(null);
    React.useEffect(() => { setBrokenManifest(null); dismissedManifestRef.current = null; }, [latestRev]);
    const hostBox = useElementBox(hostRef);
    // The frame geometry each revision LOADED at. A sandboxed page cannot be
    // poked after the fact (no reaching into an opaque origin), and pages
    // routinely measure the viewport exactly once — so when the pane settles
    // at a materially different size than the page loaded at (boot-time
    // hydration, a column resize, zoom), the only honest fix is the reader's:
    // reload through the double buffer at the new size. Verified live: a page
    // loading during boot measured the iframe's INTRINSIC 150px default and
    // baked it in, which is how a full-height game renders as a bottom sliver
    // under a black void.
    const loadedBoxRef = React.useRef(null);
    const zoomRef = React.useRef(zoom);
    zoomRef.current = zoom;
    // Pinch magnification of the live frame within its box: scale s about a
    // translation (tx, ty), in host pixels. Applied straight to the frame's
    // style so a moving pinch costs no React render.
    const pinchRef = React.useRef({ s: 1, tx: 0, ty: 0, start: null, seen: [] });
    const [pinched, setPinched] = React.useState(false);
    const [panHint, setPanHint] = React.useState(false);
    React.useEffect(() => {
        if (!pinched || canvasPanHintShown) return undefined;
        canvasPanHintShown = true;
        setPanHint(true);
        const timer = setTimeout(() => setPanHint(false), 2600);
        return () => clearTimeout(timer);
    }, [pinched]);
    const applyPinch = React.useCallback((animate = false) => {
        const el = liveIframeElRef.current;
        if (!el) return;
        const { s: scale, tx, ty } = pinchRef.current;
        const z = zoomRef.current || 1;
        const base = z !== 1 ? ` scale(${z})` : "";
        el.style.transition = animate ? "transform 180ms ease-out" : "";
        el.style.transformOrigin = "top left";
        el.style.transform = scale === 1 && !tx && !ty ? (base ? base.trim() : "") : `translate(${tx}px, ${ty}px) scale(${scale})${base}`;
        // The frame's touches arrive by message, so a touch reported after this
        // line may have been located against an earlier transform. Note when
        // each transform began, and read each touch against the one in force
        // when the frame handled it (the frame stamps the time it handled it).
        const seen = pinchRef.current.seen;
        seen.push({ at: performance.timeOrigin + performance.now(), s: scale, tx, ty });
        if (seen.length > 40) seen.splice(0, seen.length - 40);
    }, []);
    const resetPinch = React.useCallback(() => {
        pinchRef.current = { s: 1, tx: 0, ty: 0, start: null, seen: [] };
        applyPinch(true);
        setPinched(false);
    }, [applyPinch]);
    // A new revision, or a change of the zoom setting, starts unmagnified.
    // The transform was written straight onto the frame, so write it back:
    // React does not reset a style it never set.
    React.useEffect(() => {
        pinchRef.current = { s: 1, tx: 0, ty: 0, start: null, seen: [] };
        setPinched(false);
        applyPinch(false);
    }, [live?.url, zoom, applyPinch]);
    const visibleRef = React.useRef(visible);
    visibleRef.current = visible;
    // Hiding the canvas or leaving its session ends any two-finger swipe it
    // was driving, so a half-finished gesture can never complete later.
    React.useEffect(() => {
        const pinch = pinchRef.current;
        if (pinch.mode === "swipe" && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent(TWO_FINGER_SWIPE_EVENT, { detail: { phase: "cancel", gesture: pinch.gesture } }));
        }
        pinch.mode = null;
        pinch.start = null;
        pinch.gesture = null;
    }, [visible, sessionId]);

    // The interactive-canvas bridge. Provenance is THIS check: a message is
    // accepted only when its source window is the LIVE canvas iframe — the
    // staging frame, the artifact reader, file previews, and every other
    // window on the page fail the identity test. Contract validation and
    // rate limiting happen in controller.submitCanvasAction; with no
    // contract on the current revision, nothing is accepted at all.
    React.useEffect(() => {
        if (!controller || !sessionId) return undefined;
        const onMessage = (event) => {
            const frameEl = liveIframeElRef.current;
            const payload = event.data;
            if (!payload || typeof payload !== "object" || !event.source) return;
            // Only a frame loaded for THIS session: across a session switch the
            // old page is still there for a moment, and its calls are not the
            // new session's.
            const fromLive = Boolean(frameEl && event.source === frameEl.contentWindow && frameEl.dataset.session === sessionId && !frameEl.dataset.leftPage);
            // A document runs its scripts in the STAGING frame first and is
            // promoted on load — so a page that calls CanvasKV() at script
            // time posts `ready` before this frame is live. KV READS are
            // safe to answer from the staging frame of THIS canvas (it holds
            // the revision about to go live; the reply goes back to the
            // window that asked). Writes and actions stay live-frame only.
            const fromStaging = Boolean(stagingIframeElRef.current && event.source === stagingIframeElRef.current.contentWindow && stagingIframeElRef.current.dataset.session === sessionId);
            if (!fromLive && !fromStaging) return;
            if (payload.type === "canvas-answer-port") {
                // The document's first script hands it over before the page runs (CANVAS_ANSWER_PORT). Only the first port
                // a frame window gives counts: a page the frame later moves to cannot take the canvas's answers.
                const port = event.ports?.[0];
                if (port && !answerPortsRef.current.has(event.source)) answerPortsRef.current.set(event.source, port);
                return;
            }
            if (payload.type === "canvas-pinch") {
                // Only the canvas the person is looking at: the frame stays
                // mounted while hidden, and a hidden page must not zoom
                // itself or move the portal back and forward.
                if (!fromLive || !visibleRef.current) return;
                if (!["start", "move", "end"].includes(payload.phase)) return;
                if (payload.phase !== "end" && !["x", "y", "d"].every((key) => Number.isFinite(Number(payload[key])))) return;
                const pinch = pinchRef.current;
                const z = zoomRef.current || 1;
                const box = hostRef.current?.getBoundingClientRect();
                // The transform this touch was located against.
                const when = Number(payload.t) || Infinity;
                let shown = { s: 1, tx: 0, ty: 0 };
                for (let i = pinch.seen.length - 1; i >= 0; i--) {
                    if (pinch.seen[i].at <= when) { shown = pinch.seen[i]; break; }
                }
                // Where the fingers are on the host, and how far apart.
                const hx = shown.tx + shown.s * z * (Number(payload.x) || 0);
                const hy = shown.ty + shown.s * z * (Number(payload.y) || 0);
                const d = Math.max(1, Number(payload.d) || 1) * shown.s * z;
                const swipe = (phase, x = hx, y = hy) => {
                    if (!box || typeof window === "undefined") return;
                    window.dispatchEvent(new CustomEvent(TWO_FINGER_SWIPE_EVENT, { detail: { phase, x: box.left + x, y: box.top + y, gesture: pinch.gesture } }));
                };
                if (payload.phase === "start") {
                    // A gesture starts on the canvas box or not at all.
                    if (!box || hx < 0 || hy < 0 || hx > box.width || hy > box.height) { pinch.start = null; pinch.mode = null; return; }
                    pinch.gesture = {};
                    pinch.start = { s: pinch.s, x: Number(payload.x) || 0, y: Number(payload.y) || 0, d };
                    // Two fingers sideways at 1x are the phone's back and
                    // forward, as everywhere else. A magnified page keeps
                    // two fingers for moving it.
                    pinch.mode = pinch.s > 1.001 ? "pinch" : null;
                    pinch.origin = { x: hx, y: hy, d };
                    return;
                }
                if (payload.phase === "move" && pinch.start && !pinch.mode && pinch.origin) {
                    const kind = classifyTwoFinger(hx - pinch.origin.x, hy - pinch.origin.y, d - pinch.origin.d);
                    if (!kind) return;
                    pinch.mode = kind === "swipe" ? "swipe" : "pinch";
                    if (pinch.mode === "swipe") swipe("start", pinch.origin.x, pinch.origin.y);
                }
                if (pinch.mode === "swipe") {
                    if (payload.phase === "move") swipe("move");
                    else if (payload.phase === "end") { swipe("end"); pinch.mode = null; pinch.start = null; }
                    return;
                }
                if (payload.phase === "move" && pinch.start && box) {
                    // Keep the point first touched under the fingers while the
                    // scale follows their spread. Moving both fingers together
                    // moves a magnified page; spreading them zooms.
                    const next = Math.min(CANVAS_PINCH_MAX, Math.max(1, pinch.start.s * d / pinch.start.d));
                    let tx = hx - next * z * pinch.start.x;
                    let ty = hy - next * z * pinch.start.y;
                    // Never let the page slide off its box: the magnified frame
                    // always covers it edge to edge.
                    tx = Math.min(0, Math.max(box.width * (1 - next), tx));
                    ty = Math.min(0, Math.max(box.height * (1 - next), ty));
                    Object.assign(pinch, { s: next, tx: next === 1 ? 0 : tx, ty: next === 1 ? 0 : ty });
                    applyPinch(false);
                    if (next > 1.02 && !pinched) setPinched(true);
                    return;
                }
                if (payload.phase === "end") {
                    pinch.start = null;
                    pinch.mode = null;
                    if (pinch.s < 1.08) resetPinch();
                    return;
                }
                return;
            }
            if (payload.type === "moa-panel-key") {
                if (fromLive && document.activeElement === frameEl && ["Tab", "Escape"].includes(payload.key)) panelKeyRef.current?.(payload.key, payload.backwards === true);
                return;
            }
            if (payload.type === "canvas-action") {
                if (!fromLive) return;
                controller.submitCanvasAction(sessionId, payload, slot).then((result) => {
                    if (result && result.ok === false && typeof console !== "undefined") {
                        console.warn(`canvas action rejected: ${result.reason}`);
                    }
                }).catch(() => {});
                return;
            }
            // The KV bridge (door 1). The page never names the session or the
            // slot — both come from THIS frame — and never sends `by`: the
            // server stamps it from the signed-in principal.
            if (payload.type === "canvas-kv") {
                const id = payload.id;
                const transport = controller.transport;
                // Reply to the window that ASKED (live or staging), never to
                // whichever frame is live by the time the request lands, and
                // through its document's answer port (CANVAS-1).
                const source = event.source;
                const post = (message) => postToCanvas(source, message);
                const fail = (error, code = "ERROR") => post({ type: "canvas-kv-result", id, ok: false, error: String(error?.message || error || "failed"), code: error?.code || code });
                if (typeof transport?.readCanvasKv !== "function") { fail("the canvas KV store is not available on this deployment", "UNAVAILABLE"); return; }
                const op = String(payload.op || "");
                if (!fromLive && (op === "put" || op === "delete")) {
                    fail("the canvas is still loading; retry the write in a moment", "NOT_READY");
                    return;
                }
                if (op === "ready" || op === "list") {
                    transport.readCanvasKv(sessionId, slot, { prefix: payload.prefix ?? null, limit: payload.limit ?? null, after: payload.after ?? null })
                        .then((read) => post({
                            type: op === "ready" ? "canvas-kv-ready" : "canvas-kv-result",
                            id, ok: true,
                            entries: read?.entries ?? [], nextAfter: read?.nextAfter ?? null,
                            me: read?.me ?? null, canWrite: Boolean(read?.me?.canWrite), policy: read?.policy ?? "owner",
                        }))
                        .catch(fail);
                    return;
                }
                if (op === "get") {
                    transport.readCanvasKv(sessionId, slot, { key: payload.key })
                        .then((read) => post({ type: "canvas-kv-result", id, ok: true, entry: read?.entries?.[0] ?? null }))
                        .catch(fail);
                    return;
                }
                if (op === "put" || op === "delete") {
                    const one = op === "put"
                        ? { op: "put", key: payload.key, value: payload.value, ...(payload.ifMatch != null ? { ifMatch: payload.ifMatch } : {}) }
                        : { op: "delete", key: payload.key, ...(payload.ifMatch != null ? { ifMatch: payload.ifMatch } : {}) };
                    transport.writeCanvasKv(sessionId, slot, [one])
                        .then((written) => {
                            const r = written?.results?.[0] ?? { ok: false, error: "no result" };
                            post({ type: "canvas-kv-result", id, ok: Boolean(r.ok), key: r.key, rev: r.rev, capped: r.capped, error: r.error, code: r.code });
                        })
                        .catch(fail);
                    return;
                }
                fail(`unknown canvas-kv op ${op}`, "INVALID_REQUEST");
                return;
            }
            // The artifact bridge (canvas-artifact): read-only text artifacts of
            // THIS frame's session, for anyone who may read the session. The
            // page never names the session; the server checks session:read.
            if (payload.type === "canvas-artifact") {
                const source = event.source;
                void handleCanvasArtifactMessage({
                    payload,
                    sessionId,
                    fromLive,
                    controller,
                    post: (message) => postToCanvas(source, message),
                    onWatch: (filenames) => artifactWatches.watch(source, filenames),
                });
                return;
            }
            // The workspace bridge (canvas-ws): the session's folders, and the
            // commands the app's manifest declared. The SERVER checks every
            // call against that declaration, read from the drawn document;
            // this bridge adds only which canvas asked. Reads may come from
            // the staging frame; changes, commands and downloads only from
            // the live one.
            if (payload.type === "canvas-ws") {
                const id = payload.id;
                const transport = controller.transport;
                const source = event.source;
                // Through the asking document's answer port (CANVAS-1): a late answer never reaches a page the frame moved to.
                const post = (message) => postToCanvas(source, message);
                const fail = (error, code = "ERROR") => {
                    const message = String(error?.message || error || "failed");
                    if (error?.code === "CANVAS_WS_UNDECLARED" && /manifest is broken/i.test(message)) {
                        const reason = message.replace(/^.*?manifest is broken[^:]*:\s*/i, "");
                        if (reason !== dismissedManifestRef.current) setBrokenManifest(reason);
                    }
                    post({ type: "canvas-ws-result", id, ok: false, error: message, code: error?.code || code });
                };
                if (typeof transport?.canvasWorkspace !== "function") { fail("workspace access is not available on this deployment", "UNAVAILABLE"); return; }
                const op = String(payload.op || "");
                if (!fromLive && !CANVAS_WS_READS.has(op)) { fail("the canvas is still loading; retry in a moment", "NOT_READY"); return; }
                if (op === "download") {
                    // Only right after a click (or key) IN the canvas: a page must
                    // not save files on the person's computer by itself. A click
                    // anywhere counts as recent activity for a few seconds, so the
                    // canvas frame must also be the element that has focus, which
                    // it is after a click inside it and not after one elsewhere.
                    if (!navigator.userActivation?.isActive || document.activeElement !== frameEl) { fail("a download needs a click in the canvas", "NOT_ALLOWED"); return; }
                    if (canvasDownloadRef.current) { fail("a download is already running", "BUSY"); return; }
                    canvasDownloadRef.current = true;
                    const target = String(payload.path || "");
                    const name = target.split("/").filter(Boolean).pop() || "download";
                    transport.canvasWorkspace(sessionId, slot, { op: "read", path: target })
                        .then((read) => ({ read, filename: name, type: "application/octet-stream" }))
                        .catch((error) => {
                            if (error?.code !== "WORKSPACE_FILES_NOT_A_FILE") throw error;
                            return transport.canvasWorkspace(sessionId, slot, { op: "zip", path: target })
                                .then((read) => ({ read, filename: `${name}.zip`, type: "application/zip" }));
                        })
                        .then(({ read, filename, type }) => {
                            downloadBase64(read.contentBase64, filename, type);
                            post({ type: "canvas-ws-result", id, ok: true, result: { filename, size: read.size ?? null } });
                        })
                        .catch(fail)
                        .finally(() => { canvasDownloadRef.current = false; });
                    return;
                }
                const call = { op };
                for (const field of CANVAS_WS_FIELDS) if (payload[field] !== undefined) call[field] = payload[field];
                // In a sandbox, a command needs an ID. A page that asks again for the same run can send its own.
                if (op === "run" && selectSessionToolsSandbox(controller.getState(), sessionId).kind !== "null") call.operationId = typeof payload.operationId === "string" && payload.operationId ? payload.operationId : randomUuid();
                transport.canvasWorkspace(sessionId, slot, call)
                    .then((result) => {
                        if (op === "watch") canvasWatchersRef.current.add(source);
                        if (CANVAS_WS_CHANGES.has(op)) announceWorkspaceChange(sessionId, "canvas");
                        post({ type: "canvas-ws-result", id, ok: true, result });
                    })
                    .catch(fail);
            }
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, [controller, sessionId, slot, postToCanvas, artifactWatches]);

    // canvas-ws watch: tell a page that asked when the session's files may
    // have changed — an agent tool call finished, or someone changed files
    // through the portal. The page reads again what it shows.
    const selectToolActivity = React.useCallback((state) => workspaceToolActivity(state, sessionId), [sessionId]);
    const toolActivity = useControllerSelector(controller, selectToolActivity);
    const finishedToolCalls = Number(String(toolActivity || "0").split("\u0001")[0]) || 0;
    const tellWatchers = React.useCallback((reason) => {
        if (liveIframeElRef.current?.dataset.leftPage) return;
        const frameWindow = liveIframeElRef.current?.contentWindow;
        if (!frameWindow || !canvasWatchersRef.current.has(frameWindow)) return;
        postToCanvas(frameWindow, { type: "canvas-ws-change", reason });
    }, [postToCanvas]);
    const lastToolCalls = React.useRef(finishedToolCalls);
    React.useEffect(() => {
        if (finishedToolCalls === lastToolCalls.current) return undefined;
        lastToolCalls.current = finishedToolCalls;
        const timer = setTimeout(() => tellWatchers("agent"), 400);
        return () => clearTimeout(timer);
    }, [finishedToolCalls, tellWatchers]);
    React.useEffect(() => {
        let timer = null;
        const onChange = (event) => {
            if (event.detail?.sessionId !== sessionId) return;
            const reason = event.detail?.source === "pane" ? "owner" : "canvas";
            clearTimeout(timer);
            timer = setTimeout(() => tellWatchers(reason), 150);
        };
        window.addEventListener(WORKSPACE_CHANGED_EVENT, onChange);
        return () => {
            clearTimeout(timer);
            window.removeEventListener(WORKSPACE_CHANGED_EVENT, onChange);
        };
    }, [sessionId, tellWatchers]);

    // canvas-artifact: a watch belongs to one live canvas document. A replacement revision, or the page leaving
    // for another one, ends the old document's watch (and, with the last one, the live subscription).
    React.useEffect(() => {
        const el = liveIframeElRef.current;
        artifactWatches.releaseExcept(el && !leftPage && !el.dataset.leftPage ? el.contentWindow : null);
    }, [artifactWatches, live?.url, leftPage]);

    // Live KV changes for this slot → the page, as `canvas-kv-change`. A
    // pointer-only ping (value too big for the notify) fetches that one key.
    React.useEffect(() => {
        if (!controller || !sessionId || typeof controller.subscribeCanvasKv !== "function") return undefined;
        return controller.subscribeCanvasKv(sessionId, (change) => {
            if (!change || Number(change.slot) !== Number(slot)) return;
            // A page the canvas navigated to is not the canvas: no values.
            if (liveIframeElRef.current?.dataset.leftPage) return;
            const frameWindow = liveIframeElRef.current?.contentWindow;
            if (!frameWindow) return;
            const deliver = (entry) => postToCanvas(frameWindow, { type: "canvas-kv-change", key: change.key, rev: change.rev, op: change.op, ...(entry ? { v: entry.v, by: entry.by, at: entry.at } : {}) });
            if (change.op === "delete") { deliver(null); return; }
            if (change.value && typeof change.value === "object") { deliver({ v: change.value.v, by: change.value.by, at: change.value.at }); return; }
            controller.transport?.readCanvasKv?.(sessionId, slot, { key: change.key })
                .then((read) => deliver(read?.entries?.[0] ?? null))
                .catch(() => { /* the page's next list catches up */ });
        });
    }, [controller, sessionId, slot, postToCanvas]);

    React.useEffect(() => {
        if (!controller || !sessionId || !latestRev) return undefined;
        let cancelled = false;
        let retryTimer = null;
        fetchArtifactHtmlObjectUrl(controller, sessionId, slot <= 1 ? "canvas.html" : `canvas${slot}.html`, panelKeys, true, false)
            .then((url) => {
                if (cancelled) { URL.revokeObjectURL(url); return; }
                // A staging revision that never loaded is superseded here —
                // revoke it, or every rapid redraw leaks a document-sized blob.
                if (urlsRef.current.staging && urlsRef.current.staging !== urlsRef.current.live) {
                    URL.revokeObjectURL(urlsRef.current.staging);
                }
                urlsRef.current.staging = url;
                setLoadError(null);
                setStaging({ url, rev: latestRev, sessionId });
            })
            .catch(() => {
                if (cancelled) return;
                // One quiet retry for transient blips; after that, surface it.
                // The next draw event or a pane re-open also refetches.
                if (autoRetryRef.current.rev !== latestRev) autoRetryRef.current = { rev: latestRev, used: false };
                if (!autoRetryRef.current.used) {
                    autoRetryRef.current.used = true;
                    retryTimer = setTimeout(() => { if (!cancelled) setRetryTick((t) => t + 1); }, 1500);
                    return;
                }
                setLoadError({ rev: latestRev });
            });
        return () => {
            cancelled = true;
            if (retryTimer) clearTimeout(retryTimer);
        };
    }, [controller, sessionId, slot, latestRev, retryTick, panelKeys]);

    // Session switch / unmount: drop both frames — a different session is a
    // different document, and showing the old canvas under a new session is a
    // lie. Revocation goes through the ref, not state updaters.
    React.useEffect(() => () => {
        if (urlsRef.current.staging && urlsRef.current.staging !== urlsRef.current.live) {
            URL.revokeObjectURL(urlsRef.current.staging);
        }
        if (urlsRef.current.live) URL.revokeObjectURL(urlsRef.current.live);
        urlsRef.current = { live: null, staging: null };
        setLive(null);
        setStaging(null);
        setLoadError(null);
    }, [sessionId]);

    const promote = React.useCallback((frame) => {
        // Only the CURRENT staging revision promotes — a load event from a
        // frame the fetch effect already superseded must not go live again.
        if (!frame || urlsRef.current.staging !== frame.url) return;
        const oldLive = urlsRef.current.live;
        urlsRef.current.live = frame.url;
        urlsRef.current.staging = null;
        if (oldLive && oldLive !== frame.url) URL.revokeObjectURL(oldLive);
        setLive(frame);
        setStaging((current) => (current && current.url === frame.url ? null : current));
        // Record the geometry this revision loaded at (in page-viewport
        // units, i.e. divided by zoom) — the settle effect below compares
        // against it to decide when a reload is owed.
        const hostEl = hostRef.current;
        if (hostEl) {
            const rect = hostEl.getBoundingClientRect();
            const z = zoomRef.current || 1;
            loadedBoxRef.current = { w: Math.round(rect.width / z), h: Math.round(rect.height / z) };
        }
        // The surface's receipt: THIS is the one place a revision is known to
        // be truly on screen, so this is where viewed-marking lives. Mode
        // transitions marking revs viewed claimed phones saw drawings their
        // layout never showed. A frame kept MOUNTED but hidden (the sticky
        // toggle) still promotes new revisions in the background — those are
        // NOT viewed; the badge must light until the user actually looks.
        if (controller && sessionId && visibleRef.current) {
            controller.dispatch({ type: "canvas/viewed", sessionId, slot, rev: frame.rev });
        }
        // iOS: a programmatic focus into the freshly promoted frame is the
        // synchronous interaction that registers its scroller — the code
        // equivalent of the tap users discovered by accident. preventScroll
        // so the viewport never jumps. Phone-only (the desktop must not have
        // its composer focus stolen by a background draw).
        if (focusOnPromote && visibleRef.current) {
            try { liveIframeElRef.current?.focus({ preventScroll: true }); } catch { /* best effort */ }
        }
    }, [controller, sessionId, focusOnPromote]);

    // The LLM→page half of the duplex: post the latest data tick INTO the
    // live frame. Keyed on BOTH the tick and the live frame identity, so a
    // freshly promoted document (redraw, reload, cold open) replays the
    // current state without the agent doing anything — the page just needs
    // one idempotent applyData(). Posting into a cross-origin frame is
    // allowed; a page with no listener ignores it.
    React.useEffect(() => {
        if (!live || !dataRev || dataPayload === null || liveIframeElRef.current?.dataset.leftPage) return;
        const frameWindow = liveIframeElRef.current?.contentWindow;
        if (frameWindow) {
            // Through the document's answer port (CANVAS-1), as the bridges' answers.
            postToCanvas(frameWindow, { type: "canvas-data", data: dataPayload, dataRev });
            // The delta that produced this state, for pages that registered a
            // canvas-patch listener (targeted DOM updates, transitions). The
            // whole-state message above ALWAYS accompanies it — applyData
            // stays the mandatory floor; the patch is the opt-in fast path.
            if (dataPatch) postToCanvas(frameWindow, { type: "canvas-patch", patch: dataPatch, dataRev });
        }
        // On-screen injection = seen; hidden injection leaves the badge lit
        // until the user actually looks (the catch-up below files it then).
        if (controller && sessionId && visibleRef.current) {
            controller.dispatch({ type: "canvas/viewed", sessionId, slot, dataRev });
        }
    }, [live, dataRev, dataPayload, dataPatch, controller, sessionId, postToCanvas]);

    // Catch-up receipt: becoming visible with a live revision on screen IS
    // viewing it — this is what clears a badge earned while hidden.
    React.useEffect(() => {
        if (visible && live && controller && sessionId) {
            controller.dispatch({ type: "canvas/viewed", sessionId, slot, rev: live.rev, ...(dataRev ? { dataRev } : {}) });
            if (focusOnPromote) {
                try { liveIframeElRef.current?.focus({ preventScroll: true }); } catch { /* best effort */ }
            }
        }
    }, [visible, live, controller, sessionId, focusOnPromote, dataRev]);

    // Settle-reload: once the pane's size (or zoom) stops moving somewhere
    // materially different from where the live page loaded, refetch the same
    // revision through the staging buffer so the page re-runs its layout at
    // the true viewport. Debounced past the resize gesture; a couple of px
    // of tolerance so subpixel wobble never churns it.
    React.useEffect(() => {
        if (!live || !visible) return undefined;
        const z = zoom || 1;
        const w = Math.round((hostBox.width || 0) / z);
        const h = Math.round((hostBox.height || 0) / z);
        if (!w || !h) return undefined;
        const loadedAt = loadedBoxRef.current;
        if (loadedAt) {
            // A page that loaded against a REAL box owns its layout from then
            // on and is NEVER auto-reloaded: the inner window receives genuine
            // resize events when this element changes size (sandboxing blocks
            // DOM poking, not resize), and a reload would cost a stateful app
            // — a game, a half-filled form — everything it holds, for a
            // purely cosmetic guarantee. Observed live: dragging the desktop
            // window reset a farm game to day 1. Settle-reload exists ONLY to
            // rescue documents that loaded against a degenerate box — the
            // iframe's 300×150 intrinsic default before layout, or a hidden
            // host — and baked that measurement in.
            const loadedDegenerate = loadedAt.w < 220 || loadedAt.h < 170;
            if (!loadedDegenerate) return undefined;
            const dw = Math.abs(loadedAt.w - w);
            const dh = Math.abs(loadedAt.h - h);
            if (dw <= 2 && dh <= 2) return undefined;
            // Height-only jitter is iOS toolbar churn (the URL bar collapses
            // and expands, ±6% or so) — a reload for that costs the user
            // their scroll position and page state for nothing.
            if (dw <= 2 && dh / Math.max(1, loadedAt.h) < 0.15) return undefined;
        }
        const timer = setTimeout(() => {
            loadedBoxRef.current = { w, h };
            setRetryTick((t) => t + 1);
        }, 350);
        return () => clearTimeout(timer);
    }, [hostBox.width, hostBox.height, zoom, live, visible]);

    const zoomStyle = zoom !== 1 && hostBox.width > 0
        ? {
            flex: "none",
            width: `${Math.max(1, Math.round(hostBox.width / zoom))}px`,
            height: `${Math.max(1, Math.round(hostBox.height / zoom))}px`,
            transform: `scale(${zoom})`,
            transformOrigin: "top left",
        }
        : undefined;

    return React.createElement("div", { ref: hostRef, className: `ps-html-preview-host is-fitting${pinched ? " is-pinched" : ""}` },
        pinched && panHint
            ? React.createElement("span", { className: "ps-canvas-pinch-hint", role: "status" }, "Two fingers to move")
            : null,
        pinched
            ? React.createElement("button", {
                type: "button",
                className: "ps-canvas-pinch-reset",
                onClick: resetPinch,
                "aria-label": "Reset canvas zoom",
                title: "Reset canvas zoom",
            }, "1:1")
            : null,
        [live, staging].filter(Boolean).map((frame) => React.createElement("iframe", {
            key: `canvas:${frame.rev}:${frame.url}`,
            ref: frame === live
                ? ((el) => { liveIframeElRef.current = el; })
                : ((el) => { stagingIframeElRef.current = el; }),
            className: `ps-html-preview-frame${frame === live ? "" : " is-staging"}`,
            "data-session": frame.sessionId || "",
            style: zoomStyle,
            src: frame.url,
            title: "Session canvas",
            // Same sandbox contract as artifact previews — no allow-same-origin.
            sandbox: framePolicy.sandbox,
            // The autoplay Permissions Policy defaults to `self`, and a
            // sandboxed frame has an OPAQUE origin — so a canvas page could
            // build an AudioContext, get no error, and emit nothing. Granting
            // autoplay is what lets a game's sound effects actually play.
            ...(framePolicy.allow ? { allow: framePolicy.allow } : {}),
            referrerPolicy: "no-referrer",
            onLoad: frame === staging
                ? () => promote(frame)
                : (event) => {
                    event.currentTarget.dataset.leftPage = "1";
                    // CANVAS-1: the page it moved to watches nothing (its answer port is already gone with the old document).
                    const moved = event.currentTarget.contentWindow;
                    if (moved) canvasWatchersRef.current.delete(moved);
                    setLeftPage(true);
                },
        })),
        leftPage && !loadError
            ? React.createElement("div", { className: "ps-canvas-load-error", role: "status" },
                React.createElement("span", null, "The canvas opened another page here, so that page gets nothing from this session."),
                React.createElement("button", {
                    type: "button",
                    className: "ps-artifact-pane-btn",
                    onClick: () => { autoRetryRef.current = { rev: 0, used: false }; setLeftPage(false); setRetryTick((t) => t + 1); },
                }, "Show the canvas again"))
            : null,
        brokenManifest && !loadError
            ? React.createElement("div", { className: "ps-canvas-load-error", role: "status" },
                React.createElement("span", null, `This canvas app cannot use the session's files: its manifest is broken (${brokenManifest}). Ask the agent to draw it again.`),
                React.createElement("button", { type: "button", className: "ps-artifact-pane-btn", onClick: () => { dismissedManifestRef.current = brokenManifest; setBrokenManifest(null); } }, "Dismiss"))
            : null,
        loadError
            ? React.createElement("div", { className: "ps-canvas-load-error" },
                React.createElement("span", null,
                    live
                        ? `Couldn't load rev ${loadError.rev} — showing rev ${live.rev}.`
                        : `Couldn't load rev ${loadError.rev}.`),
                React.createElement("button", {
                    type: "button",
                    className: "ps-artifact-pane-btn",
                    onClick: () => { autoRetryRef.current = { rev: 0, used: false }; setLoadError(null); setRetryTick((t) => t + 1); },
                }, "Retry"))
            : null);
}

/**
 * The session's standing display: rendered from the reserved canvas.html
 * artifact and converging live on canvas_updated events.
 *
 * Desktop mounts it in the right column, where it replaces the
 * inspector/activity split while active (the artifact reader still takes
 * precedence while open and returns here). The phone mounts it as a layer over
 * the content region — see MobileCanvasLayer — and gets a stripped header: the
 * revision on one thin line with a maximize toggle, no zoom control and no ✕,
 * because there the toolbar's Canvas button is the only way in or out.
 *
 * maximized / onToggleMaximized are the phone's full-screen state, owned by
 * MobileCanvasLayer. Passing no handler simply omits the button.
 */
// Match the session-list settle: the canvas follows the selection, and the
// selection is a keypress away from changing again. Slightly longer than
// SESSION_NAV_SETTLE_MS (140) so the snapshot rides just behind the load that
// invalidates it, rather than racing it.
const CANVAS_SNAPSHOT_SETTLE_MS = 160;

// The side pane shows the session's canvas or its Workspace (its folders and
// files). The choice is a pane setting like the others: it roams with the
// profile (desktopPanes.sideTab), saved from a desktop.
function useSidePaneMode(controller) {
    const mode = useControllerSelector(controller, shownSidePaneTab);
    const choose = React.useCallback((next) => controller?.dispatch({ type: "ui/sidePaneTab", tab: next }), [controller]);
    return [mode, choose];
}

function SidePaneTabs({ mode, onChange, compact = false }) {
    // No Workspace tab here: the canvas pane as it was, a glyph for a title.
    if (!portalWorkspaceFiles) {
        return compact ? null : React.createElement("span", { className: "ps-artifact-pane-name ps-canvas-pane-glyph", title: "Canvas" }, React.createElement(CanvasGlyph));
    }
    const tab = (value, label, glyph, title) => React.createElement("button", {
        type: "button",
        role: "tab",
        className: `ps-side-pane-tab${mode === value ? " is-on" : ""}`,
        "aria-selected": mode === value,
        title,
        onClick: () => onChange(value),
    }, React.createElement(glyph), compact ? null : React.createElement("span", null, label));
    return React.createElement("span", { className: "ps-side-pane-tabs", role: "tablist", "aria-label": "Side pane" },
        tab("canvas", "Canvas", CanvasGlyph, "The session's canvas"),
        tab("workspace", "Workspace", FolderGlyph, "The session's folders and files"));
}

function CanvasPane({ controller, mobile = false, visible = true, focusOnPromote = false, maximized = false, onToggleMaximized = null }) {
    const view = useControllerSelector(controller, selectCanvasView, shallowEqualObject);
    const [paneMode, setPaneMode] = useSidePaneMode(controller);
    const workspaceTab = portalWorkspaceFiles;
    // Workflow Simplified (L1): the right block shows the canvas, the Workspace or the Workflow tab, one at a time. The
    // Workflow tab carries its own header (L4); the toolbar's Canvas and Workflow buttons switch between them.
    const onWorkflow = paneMode === WORKFLOW_SIDE_TAB;
    // A Workflow that is the active session itself (its session is not loaded) shows in the middle; the engine's canvas of
    // its run is not shown beside it (as the old workflow screen did not).
    // Only a workflow that is the active session replaces the canvas frame; the Workflow tab parks it (UI-6).
    const activeWorkflow = useControllerSelector(controller, activeSessionIsWorkflowSession);
    const isWorkflow = onWorkflow;
    const onCanvas = !onWorkflow && (!workspaceTab || paneMode === "canvas");
    const workspaceVisible = visible && !onCanvas && !onWorkflow;
    const hasOpenedWorkspaceRef = React.useRef(workspaceVisible);
    if (workspaceVisible) hasOpenedWorkspaceRef.current = true;
    const zoom = useControllerSelector(controller, (state) => Number(state.files.htmlZoom) || 1);
    const setZoom = React.useCallback((next) => {
        controller.dispatch({ type: "files/htmlZoom", zoom: next });
    }, [controller]);

    // Belt to the selection-burst braces: a pane mounted before the burst's
    // snapshot resolves (deep link straight into canvas mode) fetches it here.
    //
    // Gated on `visible`, and that gate is load-bearing. This pane is MOUNTED
    // even when the canvas is closed — hidden with inert + an off-screen
    // transform rather than unmounted, so re-showing it does not reload the
    // frame. So this effect runs on every selection change whether or not
    // anyone can see the canvas, and the memo it leans on is only free for a
    // REPEAT of the same session: each new one is a real fetch.
    //
    // Arrowing down a session list is a selection change per keypress. That
    // turned a 30-row traversal into 30 `events-before` round trips against a
    // pane nobody had opened — free on a stub, the whole network latency on a
    // remote deployment, which is exactly what session-list-perf guards.
    // A hidden canvas needs no snapshot; becoming visible re-runs this.
    //
    // And it waits for the selection to SETTLE. loadSession already debounces
    // its own burst behind SESSION_NAV_SETTLE_MS for exactly this reason —
    // this effect keyed straight off the selection and so re-armed the cost
    // the debounce had just removed. Arrowing 30 rows fired 30 snapshot
    // fetches; the cleanup cancels every one but the row you stop on.
    React.useEffect(() => {
        if (!visible || !view.sessionId) return undefined;
        const timer = setTimeout(() => {
            controller.ensureCanvasSnapshot(view.sessionId).catch(() => {});
        }, CANVAS_SNAPSHOT_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [controller, view.sessionId, visible]);

    const zenOn = useControllerSelector(controller, (s) => s?.ui?.canvasZen === true);
    const [shareOpen, setShareOpen] = React.useState(false);
    // The canvas session's sharing decision (the server's), for the public link in the share dialog.
    const canvasSharing = useControllerSelector(controller, (s) => s?.sessions?.byId?.[view.sessionId]?.sharing);
    const canvasSharingState = publicLinkSharingState(sessionSharingState({ sharing: canvasSharing }));
    const [toolbarSlot, setToolbarSlot] = React.useState(null);
    React.useEffect(() => {
        if (!maximized) { setToolbarSlot(null); return undefined; }
        // The slot is rendered by the Toolbar in the SAME commit that flips
        // maximized, so poll one frame rather than racing it.
        let raf = 0;
        const find = () => {
            const el = document.getElementById("ps-toolbar-canvas-slot");
            if (el) setToolbarSlot(el);
            else raf = requestAnimationFrame(find);
        };
        find();
        return () => cancelAnimationFrame(raf);
    }, [maximized]);
    const closeCanvas = React.useCallback(() => {
        controller.dispatch({ type: "ui/canvasOpen", open: false, sessionId: view.sessionId, manual: true });
    }, [controller, view.sessionId]);

    // The phone's header is ONE thin line: `rev 4` on the left, the
    // maximize/restore toggle hard right. Nothing else — no ✕ (the toolbar's
    // Canvas button is the way out) and no zoom control, because every pixel
    // of height here is canvas the user can no longer see.
    //
    // The strip renders whenever there is a revision to name OR the canvas is
    // maximized. That second half is not cosmetic: maximized covers the whole
    // viewport including the toolbar, so if a cleared canvas (sizeBytes 0)
    // dropped the strip it would take the only way back with it.
    //
    // With a Workspace tab the strip always renders: it holds the Canvas |
    // Workspace switch, the only way to reach the Workspace on a phone.
    const showRevStrip = mobile && !onWorkflow && (workspaceTab || view.exists || maximized);
    const landscape = useMediaQuery(PHONE_LANDSCAPE_MEDIA_QUERY);
    const foldable = mobile && maximized && landscape;
    const [pillOpen, setPillOpen] = React.useState(false);
    const pillTouch = React.useRef(0);
    React.useEffect(() => { if (!foldable) setPillOpen(false); }, [foldable]);
    React.useEffect(() => {
        if (!foldable || !pillOpen) return undefined;
        let timer;
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                // A dialog opened from the controls keeps them open.
                if (shareOpen) { arm(); return; }
                setPillOpen(false);
            }, CANVAS_PILL_FOLD_MS);
        };
        arm();
        pillTouch.current = arm;
        return () => { clearTimeout(timer); pillTouch.current = 0; };
    }, [foldable, pillOpen, shareOpen]);
    const folded = foldable && !pillOpen;
    // Zen and full screen, one set for the canvas and the Workflow tab (owner, 2026-11-06T06:28Z: "exact same behavior as
    // the canvas"). Both use the same stored flags, so switching between the canvas and the Workflow tab keeps the mode.
    // Zen: sessions step away, session becomes a rail, this block is the workbench.
    const zenButton = () => React.createElement("button", {
        type: "button",
        className: `ps-artifact-pane-btn${zenOn ? " is-active" : ""}`,
        onClick: () => controller.dispatch({ type: "ui/canvasZen" }),
        title: zenOn ? "Leave zen — bring back sessions and panels" : "Zen — chat rail + canvas only",
        "aria-label": zenOn ? "Leave zen mode" : "Zen mode",
    }, React.createElement(ZenGlyph));
    // Full screen. No ✕ beside it: the toolbar's Canvas (or Workflow) button is the way out. While full screen the
    // controls are promoted into the toolbar, so the way back never disappears with the pane that drew it.
    const fullScreenButton = () => React.createElement("button", {
        type: "button",
        className: "ps-artifact-pane-btn",
        onClick: () => controller.dispatch({ type: "ui/canvasMaximized", on: true }),
        title: "Full screen — hide chat and sessions",
        "aria-label": "Full screen canvas",
    }, React.createElement(MaximizeGlyph));
    // The phone's maximize/restore toggle (MobileCanvasLayer's own state, shared by the canvas and the Workflow tab).
    const phoneMaximizeButton = () => (onToggleMaximized ? React.createElement("button", {
        type: "button",
        className: "ps-canvas-max-btn",
        onClick: onToggleMaximized,
        title: maximized ? "Back to the inset canvas" : "Maximize — cover the whole screen",
        "aria-label": maximized ? "Restore canvas" : "Maximize canvas",
    }, React.createElement(maximized ? RestoreGlyph : MaximizeGlyph)) : null);
    // The Workflow tab draws its own header; these go at its right end. Full screen on a desktop also puts the canvas's
    // controls in the toolbar's left slot. Owner, 2026-11-06T19:40Z (F7): there, beside his name, two faint glyphs read as
    // no way out at all; so in full screen the tab's header keeps one, framed, where Full screen was pressed.
    const workflowModeButtons = !onWorkflow ? null
        : mobile ? phoneMaximizeButton()
        : maximized ? React.createElement(WorkflowToolButton, { label: "Exit full screen", glyph: "exit-full-screen", "data-action": "exit-full-screen",
            title: workflowTabButtonTip("exit-full-screen"), onClick: () => controller.dispatch({ type: "ui/canvasMaximized", on: false }) })
        : React.createElement(React.Fragment, null, zenButton(), fullScreenButton());
    const header = onWorkflow && (mobile || !maximized) ? null : mobile
        ? (showRevStrip && folded
            ? React.createElement("header", { className: "ps-artifact-pane-bar is-rev-strip is-folded" },
                React.createElement("button", {
                    type: "button",
                    className: "ps-canvas-max-btn ps-canvas-pill-handle",
                    onClick: () => setPillOpen(true),
                    title: "Canvas controls",
                    "aria-label": "Canvas controls",
                    "aria-expanded": "false",
                }, React.createElement(MoreGlyph)))
            : showRevStrip
            ? React.createElement("header", {
                className: `ps-artifact-pane-bar is-rev-strip${foldable ? " is-unfolded" : ""}`,
                ...(foldable ? { onPointerDown: () => { if (typeof pillTouch.current === "function") pillTouch.current(); } } : {}),
            },
                React.createElement(SidePaneTabs, { mode: paneMode, onChange: setPaneMode, compact: true }),
                React.createElement("span", { className: "ps-artifact-pane-type", title: onCanvas ? (view.note || undefined) : undefined },
                    onCanvas ? (isWorkflow ? "Details" : view.exists ? `${view.name ? `${view.name} \u00b7 ` : ""}rev ${view.latestRev}` : "") : "Workspace"),
                onCanvas && !isWorkflow ? React.createElement(CanvasSlotControls, { controller, view, compact: true }) : null,
                onCanvas && view.exists && !isWorkflow
                    ? React.createElement("button", {
                        type: "button",
                        className: "ps-canvas-max-btn",
                        onClick: () => setShareOpen(true),
                        title: "Share this canvas — copy a view link",
                        "aria-label": "Share canvas",
                    }, React.createElement(CanvasLinkGlyph))
                    : null,
                phoneMaximizeButton())
            : null)
        : (maximized ? (toolbarSlot ? createPortal(React.createElement(React.Fragment, null,
            React.createElement(SidePaneTabs, { mode: paneMode, onChange: setPaneMode, compact: true }),
            onCanvas && (view.exists || isWorkflow)
                ? React.createElement("span", { className: "ps-toolbar-canvas-rev" }, isWorkflow ? "Details" : `${view.name ? `${view.name} \u00b7 ` : ""}rev ${view.latestRev}`)
                : null,
            onCanvas && !isWorkflow ? React.createElement(CanvasSlotControls, { controller, view, compact: true }) : null,
            onCanvas && view.exists && !isWorkflow ? React.createElement(HtmlZoomControl, { zoom, setZoom }) : null,
            React.createElement("button", {
                type: "button",
                className: `ps-artifact-pane-btn${zenOn ? " is-active" : ""}`,
                // Full screen covers the workspace, so a bare zen toggle
                // changes state UNDER the layer and looks dead. From here zen
                // means "step down into zen": drop full screen in the same
                // click so the change is visible.
                onClick: () => {
                    controller.dispatch({ type: "ui/canvasMaximized", on: false });
                    controller.dispatch({ type: "ui/canvasZen", on: !zenOn });
                },
                title: zenOn ? "Leave zen — bring back sessions and panels" : "Zen — chat rail + canvas only",
                "aria-label": zenOn ? "Leave zen mode" : "Zen mode",
            }, React.createElement(ZenGlyph)),
            React.createElement("button", {
                type: "button",
                className: "ps-artifact-pane-btn ps-toolbar-canvas-restore",
                onClick: () => controller.dispatch({ type: "ui/canvasMaximized", on: false }),
                title: "Back to the sessions view",
                "aria-label": "Restore canvas",
            }, React.createElement(RestoreGlyph))), toolbarSlot) : null)
        : React.createElement("header", { className: "ps-artifact-pane-bar" },
            React.createElement("span", { className: "ps-artifact-pane-heading" },
                React.createElement(SidePaneTabs, { mode: paneMode, onChange: setPaneMode }),
                onCanvas && (view.exists || isWorkflow)
                    ? React.createElement("span", { className: "ps-artifact-pane-type", title: view.note || undefined },
                        isWorkflow ? "Details" : `${view.name ? `${view.name} \u00b7 ` : ""}rev ${view.latestRev}`)
                    : null,
                onCanvas && !isWorkflow ? React.createElement(CanvasSlotControls, { controller, view }) : null),
            React.createElement("span", { className: "ps-artifact-pane-actions" },
                onCanvas && view.exists && !isWorkflow ? React.createElement(HtmlZoomControl, { zoom, setZoom }) : null,
                onCanvas && view.exists && !isWorkflow
                    ? React.createElement("button", {
                        type: "button",
                        className: "ps-artifact-pane-btn",
                        onClick: () => setShareOpen(true),
                        title: "Share this canvas — copy a view link",
                        "aria-label": "Share canvas",
                    }, React.createElement(CanvasLinkGlyph))
                    : null,
                // Zen: the mode for "the work happens on the canvas, session is
                // for steering". Full screen hides this whole bar and promotes
                // the rev and the way back into the portal header.
                zenButton(),
                fullScreenButton())));

    return React.createElement("section", {
        className: "ps-artifact-pane ps-canvas-pane",
        role: "region",
        "aria-label": "Session canvas",
    },
    header,
    // Both views stay mounted, so switching keeps the canvas page's state
    // and the Workspace's open file. The one not shown is parked off to the
    // side (not hidden: a canvas frame must never load hidden, see the iOS
    // note on .ps-canvas-pane .ps-html-preview-frame).
    React.createElement("div", { className: "ps-artifact-pane-body ps-side-pane-body" },
        // A parked layer is inert and hidden from assistive technology too: it is not on screen (moved out of a box that
        // clips it), so nothing may read it as shown.
        React.createElement("div", { className: `ps-side-pane-layer${onCanvas ? "" : " is-parked"}`, inert: !onCanvas,
            ...(onCanvas ? {} : { "aria-hidden": "true" }) },
            activeWorkflow
                ? React.createElement("div", { className: "ps-canvas-blank" }, React.createElement("p", null, "This Workflow is shown in the middle."))
                : view.exists
                ? React.createElement(CanvasFrame, {
                    key: `slot:${view.slot}`,
                    controller,
                    sessionId: view.sessionId,
                    slot: view.slot,
                    latestRev: view.latestRev,
                    zoom,
                    visible: visible && onCanvas,
                    focusOnPromote,
                    dataRev: view.latestDataRev,
                    dataPayload: view.dataPayload,
                    dataPatch: view.dataPatch,
                })
                : React.createElement("div", { className: "ps-canvas-blank" },
                    React.createElement("p", { className: "ps-canvas-blank-title" }, "Nothing on the canvas yet."),
                    React.createElement("p", null,
                        "Ask the agent to draw — a dashboard, a chart, a diagram — or it will draw when it has something worth showing."))),
        workspaceTab && hasOpenedWorkspaceRef.current
            ? React.createElement("div", { className: `ps-side-pane-layer${onCanvas || onWorkflow ? " is-parked" : ""}`, inert: onCanvas || onWorkflow,
                ...(onCanvas || onWorkflow ? { "aria-hidden": "true" } : {}) },
                React.createElement(WorkspacePane, { key: view.sessionId || "none", controller, sessionId: view.sessionId, visible: workspaceVisible }))
            : null,
        // The Workflow tab (06): mounted only while the right block shows it (a hidden block is parked, not unmounted, so a
        // tab left mounted would keep reading its Workflows); its state lives in the store.
        onWorkflow && visible
            ? React.createElement("div", { className: "ps-side-pane-layer ps-wf-layer" },
                React.createElement(WorkflowTab, { controller, mobile, modeButtons: workflowModeButtons,
                    // F8: the graph fits again when the display mode changes its size (owner, 2026-11-06T19:40Z).
                    displayMode: maximized ? "full" : !mobile && zenOn ? "zen" : "normal" }))
            : null),
        shareOpen && view.exists
            ? React.createElement(CanvasShareDialog, {
                controller,
                sessionId: view.sessionId,
                slot: view.slot,
                onClose: () => setShareOpen(false),
                sharingState: canvasSharingState,
            })
            : null);
}

// On a phone, Activity is a tab of the diagnostics view rather than a stop of
// the toolbar button. The phone's diagnostics view provides this; desktop
// never does, so its tab row is unchanged.
const MobileDiagnosticsContext = React.createContext(null);

function InspectorTabs({ activeTab, controller }) {
    const visibleTabs = React.useMemo(() => getVisibleInspectorTabs(controller), [controller]);
    const phoneDiagnostics = React.useContext(MobileDiagnosticsContext);
    const activityActive = Boolean(phoneDiagnostics?.activityActive);
    // Icon-only tabs: the full label (e.g. "Node Map") lives in the IconButton
    // tooltip, so there's no per-label width pressure and no mobile shortening.
    // Default IconButton className ("ps-toolbar-button") so these render
    // identically to the session toolbar icons.
    return React.createElement("div", { className: "ps-tab-row ps-tab-row-icons" },
        visibleTabs.map((tab) => React.createElement(IconButton, {
            key: tab,
            icon: INSPECTOR_TAB_ICONS[tab] ? React.createElement(INSPECTOR_TAB_ICONS[tab]) : "•",
            label: INSPECTOR_TAB_LABELS[tab] || tab,
            active: !activityActive && activeTab === tab,
            onClick: () => {
                phoneDiagnostics?.selectInspector();
                controller.setFocus("inspector");
                controller.selectInspectorTab(tab).catch(() => {});
            },
        })),
        phoneDiagnostics
            ? React.createElement(IconButton, {
                key: "activity",
                icon: React.createElement(ActivityPaneGlyph),
                label: "Activity",
                active: activityActive,
                onClick: () => {
                    phoneDiagnostics.selectActivity();
                    controller.setFocus("activity");
                },
            })
            : null);
}

// `previewOnly` renders JUST the artifact preview panel, so the desktop layout
// can host it in the activity slot where it gets the existing row resizer.
// Detached this way the preview is resizable; nested inside the inspector it
// could only ever have half of a pane.
function FilesPane({ controller, focused, mobile = false, previewOnly = false, nativeScroll = false, chromeless = false }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const fileInputRef = React.useRef(null);
    const viewState = useControllerSelector(controller, (state) => {
        const activeSessionId = state.sessions.activeSessionId;
        const layout = computeStateLayout(state);
        const paneWidth = (mobile || state.files.fullscreen)
            ? (state.ui.layout?.viewportWidth ?? 120)
            : layout.rightWidth;
        return {
            activeSessionId,
            sessionsById: state.sessions.byId,
            sessionsFlat: state.sessions.flat,
            filesBySessionId: state.files.bySessionId,
            filesFilter: state.files.filter,
            selectedArtifactId: state.files.selectedArtifactId,
            markedIds: state.files.markedIds || [],
            previewOrigin: state.files.previewOrigin || null,
            focused,
            previewScroll: state.ui.scroll.filePreview,
            fullscreen: Boolean(state.files.fullscreen),
            contentWidth: Math.max(20, paneWidth - 4),
            canBrowserUpload: supportsBrowserFileUploads(controller),
            canPathUpload: supportsPathArtifactUploads(controller),
            canDeleteArtifacts: supportsArtifactDelete(controller),
            canOpenLocally: supportsLocalFileOpen(controller),
        };
    }, shallowEqualObject);
    const selectorState = React.useMemo(() => ({
        sessions: {
            activeSessionId: viewState.activeSessionId,
            byId: viewState.sessionsById,
            flat: viewState.sessionsFlat,
        },
        files: {
            bySessionId: viewState.filesBySessionId,
            selectedArtifactId: viewState.selectedArtifactId,
            filter: viewState.filesFilter,
            fullscreen: viewState.fullscreen,
        },
        ui: {
            scroll: {
                filePreview: viewState.previewScroll,
            },
        },
    }), [
        viewState.activeSessionId,
        viewState.filesBySessionId,
        viewState.filesFilter,
        viewState.fullscreen,
        viewState.previewScroll,
        viewState.selectedArtifactId,
        viewState.sessionsById,
        viewState.sessionsFlat,
    ]);
    const filesView = React.useMemo(() => selectFilesView(selectorState, {
        listWidth: Math.max(18, viewState.contentWidth - 4),
        previewWidth: Math.max(18, viewState.contentWidth - 4),
        showHints: false,
    }), [selectorState, viewState.contentWidth]);
    const items = React.useMemo(() => selectFileBrowserItems(selectorState), [selectorState]);
    const hasSelection = items.length > 0;

    const uploadFiles = React.useCallback((files) => {
        const nextFiles = Array.isArray(files) ? files.filter(Boolean) : [];
        if (nextFiles.length === 0) return;
        controller.uploadArtifactFiles(nextFiles).catch(() => {});
    }, [controller]);

    const openUploadPicker = React.useCallback(() => {
        if (viewState.canBrowserUpload && fileInputRef.current) {
            fileInputRef.current.click();
            return;
        }
        if (viewState.canPathUpload) {
            controller.handleCommand(UI_COMMANDS.OPEN_ARTIFACT_UPLOAD).catch(() => {});
        }
    }, [controller, viewState.canBrowserUpload, viewState.canPathUpload]);

    // Declared BEFORE panelActions, which reads it. When this sat further down
    // the component it was a temporal dead zone violation: panelActions threw
    // "Cannot access 'markedSet' before initialization" during render, React
    // unmounted the whole tree, and the portal went blank on opening Artifacts.
    const markedSet = React.useMemo(() => new Set(viewState.markedIds || []), [viewState.markedIds]);

    const panelActions = React.createElement(React.Fragment, null,
        // Bulk actions only appear once something is marked, so the header
        // stays quiet in the common single-selection case.
        markedSet.size > 0
            ? React.createElement(React.Fragment, null,
                React.createElement("span", {
                    className: "ps-mini-button-label",
                    style: { padding: "0 6px", opacity: 0.85 },
                    title: "Cmd/Ctrl-click to mark, Shift-click for a range",
                }, `${markedSet.size} marked`),
                viewState.canDeleteArtifacts
                    ? React.createElement(IconButton, {
                        icon: React.createElement(TerminateGlyph),
                        label: `Delete ${markedSet.size} marked`,
                        onClick: () => controller.deleteMarkedArtifacts().catch(() => {}),
                    })
                    : null,
                React.createElement(IconButton, {
                    icon: "✕",
                    label: "Clear marks",
                    onClick: () => controller.clearArtifactMarks(),
                }))
            : null,
        React.createElement("input", {
            ref: fileInputRef,
            type: "file",
            className: "ps-hidden-file-input",
            multiple: true,
            tabIndex: -1,
            "aria-hidden": "true",
            onChange: (event) => {
                uploadFiles(Array.from(event.currentTarget.files || []));
                event.currentTarget.value = "";
            },
        }),
        React.createElement(IconButton, {
            icon: React.createElement(UploadGlyph),
            label: "Upload",
            onClick: openUploadPicker,
            disabled: !viewState.canBrowserUpload && !viewState.canPathUpload,
        }),
        React.createElement(IconButton, {
            icon: React.createElement(DownloadGlyph),
            label: "Download",
            onClick: () => controller.handleCommand(UI_COMMANDS.DOWNLOAD_SELECTED_FILE).catch(() => {}),
            disabled: !hasSelection,
        }),
        // Deep link to THIS artifact, opened full screen. Same URL shape the
        // agent's show_artifact tool hands back, so a link pasted in chat and a
        // link copied here land in exactly the same place.
        React.createElement(IconButton, {
            icon: "🔗",
            label: "Copy link to this artifact",
            onClick: () => {
                const url = buildArtifactLinkUrl(filesView.selectedSessionId, filesView.selectedFilename);
                if (!url) return;
                copySessionLinkText(url);
                controller.dispatch({ type: "ui/status", text: ARTIFACT_LINK_COPIED_STATUS });
            },
            disabled: !hasSelection || !filesView.selectedFilename,
        }),
        // Trash, not "✕" — the bulk-delete two buttons away was already a trash
        // can, and "✕" means "clear marks" in this same row.
        viewState.canDeleteArtifacts ? React.createElement(IconButton, {
            icon: React.createElement(TerminateGlyph),
            label: "Delete",
            onClick: () => controller.handleCommand(UI_COMMANDS.DELETE_SELECTED_FILE).catch(() => {}),
            disabled: !hasSelection,
        }) : null,
        viewState.canOpenLocally ? React.createElement(IconButton, {
            icon: "↗",
            label: "Open locally",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_SELECTED_FILE).catch(() => {}),
            disabled: !hasSelection,
        }) : null,
        React.createElement(IconButton, {
            icon: React.createElement(FunnelGlyph),
            label: "Filter",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_FILES_FILTER).catch(() => {}),
        }),
        // Desktop keeps the plain fullscreen toggle it has always had. The
        // back affordance belongs to the mobile overlay, which renders its own
        // top bar — putting it here too would change desktop behavior.
        React.createElement(IconButton, {
            icon: React.createElement(viewState.fullscreen ? CollapseGlyph : ExpandGlyph),
            label: viewState.fullscreen ? "Exit fullscreen" : "Fullscreen",
            onClick: () => controller.handleCommand(UI_COMMANDS.TOGGLE_FILE_PREVIEW_FULLSCREEN).catch(() => {}),
        }));

    // Keyboard selection has to drag the viewport with it, exactly as the
    // session list does — otherwise j/k walks the selection straight out of
    // view and the list appears frozen.
    const selectedItemRef = React.useRef(null);
    React.useEffect(() => {
        const node = selectedItemRef.current;
        if (node && typeof node.scrollIntoView === "function") {
            node.scrollIntoView({ block: "nearest" });
        }
    }, [filesView.selectedIndex, viewState.selectedArtifactId]);

    const listContent = items.length === 0
        ? normalizeLines(filesView.listBodyLines || []).map((line, index) => React.createElement(Line, {
            key: `empty:${index}`,
            line,
            theme,
        }))
        : items.map((item, index) => React.createElement("button", {
            key: item.id,
            type: "button",
            ref: index === filesView.selectedIndex ? selectedItemRef : null,
            className: `ps-list-button${index === filesView.selectedIndex ? " is-selected" : ""}`
                + (markedSet.has(item.id) ? " is-marked" : ""),
            onClick: (event) => {
                controller.setFocus("inspector");
                // Cmd/Ctrl toggles one, Shift extends a run, plain click
                // selects and drops the marks — the usual list conventions.
                if (event.metaKey || event.ctrlKey) {
                    controller.toggleArtifactMark(item);
                    return;
                }
                if (event.shiftKey) {
                    controller.markArtifactRange(item);
                    return;
                }
                controller.clearArtifactMarks();
                controller.selectFileBrowserItem(item)
                    .then(() => { if (mobile) controller.handleCommand(UI_COMMANDS.TOGGLE_FILE_PREVIEW_FULLSCREEN).catch(() => {}); })
                    .catch(() => {});
            },
        }, React.createElement(Line, {
            line: normalizeLines([filesView.listBodyLines?.[index]])[0],
            theme,
        })));

    // A .patch/.diff artifact is rendered AS a diff — gutter markers, add/remove
    // tinting — rather than as undifferentiated grey text. This is the whole
    // point of clicking through from the transcript.
    const previewReady = !filesView.previewLoading && !filesView.previewError;
    const previewIsDiff = previewReady
        && isDiffArtifact(filesView.selectedFilename, filesView.previewContentType)
        && !filesView.previewIsBinary
        && Boolean(filesView.previewContent);

    // Images are routed by content type OR extension, and go to the binary
    // panel even when the payload is text (SVG) — it owns the authenticated
    // fetch → object URL path that renders an artifact safely.
    const previewIsImage = previewReady
        && (IMAGE_CONTENT_TYPE_RE.test(String(filesView.previewContentType || ""))
            || IMAGE_FILENAME_RE.test(String(filesView.selectedFilename || "")));

    // Source files get real syntax highlighting instead of undifferentiated
    // grey text — the same highlighter the chat code blocks use.
    const previewCodeLanguage = previewReady
        && !filesView.previewIsBinary
        && !previewIsDiff
        && filesView.previewRenderMode !== "markdown"
        && Boolean(filesView.previewContent)
        ? codeLanguageForArtifact(filesView.selectedFilename)
        : null;

    // Detached (desktop) => the preview is its own pane in the activity slot and
    // claims activity focus, so arrows/j/k/PgUp scroll IT. Inline (mobile) it is
    // part of the inspector and keeps inspector focus.
    const previewFocusRegion = previewOnly ? "activity" : null;
    // In the mobile overlay the browser owns scrolling outright.
    const previewPaneKey = nativeScroll ? null : "filePreview";

    const previewIsTabular = previewReady
        && !filesView.previewIsBinary
        && isTabularArtifact(filesView.selectedFilename, filesView.previewContentType)
        && Boolean(filesView.previewContent);

    // HTML renders as HTML. Note this branch does NOT require previewContent:
    // the frame streams the artifact's own bytes, so it works even when the
    // text preview was truncated or never loaded.
    const previewIsHtml = previewReady
        && !filesView.previewIsBinary
        && isHtmlArtifact(filesView.selectedFilename, filesView.previewContentType);

    const previewPane = previewIsHtml
        ? React.createElement(HtmlArtifactPreviewPanel, {
            controller,
            sessionId: filesView.selectedSessionId,
            filename: filesView.selectedFilename,
            contentType: filesView.previewContentType,
            sizeBytes: filesView.previewSizeBytes,
            theme,
            color: "cyan",
            focused: false,
            title: null,
            chromeless,
        })
        : previewIsTabular
        ? React.createElement(RenderedPreviewPanel, {
            controller, title: null, color: "cyan", focused: false, theme,
            paneKey: previewPaneKey, scrollOffset: viewState.previewScroll,
            className: "ps-csv-preview", focusRegion: previewFocusRegion,
        }, React.createElement(TabularPreview, {
            content: filesView.previewContent,
            filename: filesView.selectedFilename,
        }))
        : previewIsImage
        ? React.createElement(BinaryArtifactPreviewPanel, {
            title: null,
            color: "cyan",
            focused: false,
            theme,
            filename: filesView.selectedFilename,
            contentType: filesView.previewContentType,
            sizeBytes: filesView.previewSizeBytes,
            source: filesView.previewSource,
            uploadedAt: filesView.previewUploadedAt,
            controller,
            sessionId: filesView.selectedSessionId,
        })
        : previewCodeLanguage
        ? React.createElement(RenderedPreviewPanel, {
            controller, title: null, color: "cyan", focused: false, theme,
            paneKey: previewPaneKey, scrollOffset: viewState.previewScroll,
            className: "ps-diff-preview", focusRegion: previewFocusRegion,
        },
            React.createElement("pre", { className: "ps-md-code-pre" },
                React.createElement("code", null,
                    renderHighlightedCode(filesView.previewContent, previewCodeLanguage, theme))))
        : previewIsDiff
        ? React.createElement(RenderedPreviewPanel, {
            controller, title: null, color: "cyan", focused: false, theme,
            paneKey: previewPaneKey, scrollOffset: viewState.previewScroll,
            className: "ps-diff-preview", focusRegion: previewFocusRegion,
        },
            React.createElement("pre", { className: "ps-md-code-pre is-diff" },
                React.createElement("code", null, renderDiffCode(filesView.previewContent, theme))))
        : filesView.previewRenderMode === "markdown"
        && !filesView.previewLoading
        && !filesView.previewError
        ? React.createElement(MarkdownPreviewPanel, {
            controller,
            title: null,
            color: "cyan",
            focused: false,
            scrollOffset: viewState.previewScroll,
            paneKey: previewPaneKey,
            theme,
            focusRegion: previewFocusRegion,
            content: stripYamlFrontmatter(filesView.previewContent || ""),
        })
        : filesView.previewIsBinary
            && !filesView.previewLoading
            && !filesView.previewError
            ? React.createElement(BinaryArtifactPreviewPanel, {
                title: null,
                color: "cyan",
                focused: false,
                theme,
                filename: filesView.selectedFilename,
                contentType: filesView.previewContentType,
                sizeBytes: filesView.previewSizeBytes,
                source: filesView.previewSource,
                uploadedAt: filesView.previewUploadedAt,
                controller,
                sessionId: filesView.selectedSessionId,
            })
        : React.createElement(ScrollLinesPanel, {
            controller,
            title: null,
            color: "cyan",
            focused: false,
            lines: filesView.previewLines,
            scrollOffset: viewState.previewScroll,
            scrollMode: "top",
            paneKey: previewPaneKey,
            focusRegion: previewFocusRegion,
            className: "is-preview is-wrapped",
        });
    const view = viewState;

    if (previewOnly) return previewPane;

    return React.createElement(Panel, {
        title: view.fullscreen
            ? filesView.fullscreenTitle
            : (mobile && filesView.panelTitleMobile)
                ? filesView.panelTitleMobile
                : filesView.panelTitle,
        color: "magenta",
        focused: view.focused,
        actions: panelActions,
        theme,
    },
    React.createElement(InspectorTabs, { activeTab: "files", controller }),
    // Fullscreen files mode shows only the preview pane; the list stays hidden.
    view.fullscreen
        ? previewPane
        : React.createElement("div", {
            // The pane is a LIST, full stop. Desktop detaches the preview into
            // the activity slot; mobile opens the full-screen overlay on tap.
            // Neither wants a cramped preview stacked under the list.
            className: "ps-files-grid is-list-only",
        },
            // No nested panel: the enclosing Files pane is already the box, and
            // a second border + header inside it only ate vertical space to
            // restate what the pane title says.
            React.createElement("div", { className: "ps-action-list ps-files-list" }, listContent),
        ));
}

function InspectorPane({ controller, mobile = false, panelClassName = "", extraActions = null }) {
    const viewState = useControllerSelector(controller, (state) => {
        const layout = computeStateLayout(state);
        const inspectorTab = state.ui.inspectorTab;
        const paneWidth = mobile
            ? (state.ui.layout?.viewportWidth ?? 120)
            : layout.rightWidth;
        return {
            inspectorTab,
            statsViewMode: state.ui.statsViewMode,
            // The Node Map renders from the worker registry: subscribe to it
            // here or the pane never re-renders when rows arrive.
            adminWorkers: state.admin?.workers,
            nodeMapSelectedNode: state.ui.nodeMapSelectedNode,
            activeSessionId: state.sessions.activeSessionId,
            sessionsById: state.sessions.byId,
            sessionsFlat: state.sessions.flat,
            historyBySessionId: state.history.bySessionId,
            sessionStats: state.sessionStats,
            fleetStats: state.fleetStats,
            connection: state.connection,
            orchestrationBySessionId: state.orchestration.bySessionId,
            executionHistoryBySessionId: state.executionHistory?.bySessionId || {},
            executionHistoryFormat: state.executionHistory?.format || "pretty",
            logs: state.logs,
            files: state.files,
            focused: state.ui.focusRegion === "inspector",
            scroll: state.ui.scroll.inspector,
            followBottom: state.ui.followBottom?.inspector !== false,
            logsTailing: state.logs.tailing,
            filesFullscreen: Boolean(state.files.fullscreen),
            contentWidth: getPortalInspectorContentWidth(paneWidth, inspectorTab, mobile),
        };
    }, shallowEqualObject);
    const selectorState = React.useMemo(() => ({
        sessions: {
            activeSessionId: viewState.activeSessionId,
            byId: viewState.sessionsById,
            flat: viewState.sessionsFlat,
        },
        history: {
            bySessionId: viewState.historyBySessionId,
        },
        sessionStats: viewState.sessionStats,
        fleetStats: viewState.fleetStats,
        connection: viewState.connection,
        // selectInspector → buildNodeMapLines reads the registry from here.
        // Omitting it made the Node Map permanently blind to worker rows
        // (and to every refresh attempt) no matter what the controller did.
        admin: { workers: viewState.adminWorkers },
        ui: {
            inspectorTab: viewState.inspectorTab,
            statsViewMode: viewState.statsViewMode,
            nodeMapSelectedNode: viewState.nodeMapSelectedNode,
            scroll: {
                inspector: viewState.scroll,
            },
        },
        logs: viewState.logs,
        files: viewState.files,
        orchestration: {
            bySessionId: viewState.orchestrationBySessionId,
        },
        executionHistory: {
            bySessionId: viewState.executionHistoryBySessionId,
            format: viewState.executionHistoryFormat,
        },
    }), [
        viewState.activeSessionId,
        viewState.adminWorkers,
        viewState.connection,
        viewState.executionHistoryBySessionId,
        viewState.executionHistoryFormat,
        viewState.fleetStats,
        viewState.nodeMapSelectedNode,
        viewState.files,
        viewState.historyBySessionId,
        viewState.inspectorTab,
        viewState.sessionStats,
        viewState.statsViewMode,
        viewState.logs,
        viewState.orchestrationBySessionId,
        viewState.scroll,
        viewState.sessionsById,
        viewState.sessionsFlat,
    ]);
    // allowWideColumns let the sequence grid exceed the viewport so a phone
    // could pan it — in practice it rendered clipped on BOTH edges (the
    // timestamps and the STATS header sliced off) and read as broken. Fitting
    // to width collapses surplus lanes into "…" instead, which is legible.
    //
    // The width itself is the pane's MEASURED column count wherever a
    // measurement exists — the legacy-model rightWidth imagines a split the
    // portal's draggable grid does not honor, which is how the sequence grid
    // used to spill past the pane edge and the stats boxes arrived pre-sliced.
    const [measuredCols, panelRef] = useMeasuredPaneColumns();
    const contentWidth = measuredCols ?? viewState.contentWidth;
    const inspector = React.useMemo(() => selectInspector(selectorState, {
        width: contentWidth,
    }), [selectorState, contentWidth]);
    const completionByTurn = React.useMemo(() => {
        const history = viewState.activeSessionId
            ? viewState.historyBySessionId?.get(viewState.activeSessionId) || null
            : null;
        const map = new Map();
        for (const event of history?.events || []) {
            if (event?.eventType !== "session.turn_completed") continue;
            const turn = Number(event?.data?.turnIndex ?? event?.data?.iteration);
            if (Number.isFinite(turn)) map.set(turn, event);
        }
        return map;
    }, [viewState.activeSessionId, viewState.historyBySessionId]);
    const renderSequenceBody = React.useCallback((lines, theme) => (
        React.createElement(PortalSequenceLines, { lines, theme, completionByTurn })
    ), [completionByTurn]);
    const renderNodeMapBody = React.useCallback((lines, theme) => (
        React.createElement(PortalNodeMapLines, { lines, theme, controller })
    ), [controller]);
    // The nodes tab owns its freshness: registry + history load on entry and
    // every 10s while open, independent of any host sync loop. Errors keep
    // fetchedAt unset, so each tick retries until the diagnosis line clears.
    React.useEffect(() => {
        if (viewState.inspectorTab !== "nodes") return undefined;
        void controller.ensureInspectorData("nodes");
        const timer = window.setInterval(() => {
            void controller.ensureInspectorData("nodes");
        }, 10_000);
        return () => window.clearInterval(timer);
    }, [controller, viewState.inspectorTab]);

    // Ground-truth clamp, phones only. The global column count comes from a
    // window-level probe that phones have repeatedly proven able to lie to
    // (pinch state, desktop-site layout viewports, probe-context fonts). The
    // pane itself cannot lie: it measures its own content box and its own
    // rendered line font, and when the published count disagrees materially it
    // republishes from those measurements. Runs after paint on mount and tab
    // switches; the ±2 tolerance keeps it from ping-ponging with publish().
    const clampFrameRef = React.useRef(null);
    const [fontsLoadedSeq, setFontsLoadedSeq] = React.useState(0);
    React.useEffect(() => onWebFontsLoaded(() => setFontsLoadedSeq((n) => n + 1)), []);
    React.useEffect(() => {
        if (!mobile) return undefined;
        clampFrameRef.current = requestAnimationFrame(() => {
            try {
                const panel = document.querySelector(".ps-mobile-pane-fill .ps-inspector-pane .ps-scroll-panel");
                const line = panel ? panel.querySelector(".ps-line") : null;
                if (!panel || !line) return;
                const cs = window.getComputedStyle(line);
                const probe = document.createElement("span");
                probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;";
                probe.style.fontFamily = cs.fontFamily;
                probe.style.fontSize = cs.fontSize;
                probe.style.fontWeight = cs.fontWeight;
                probe.style.letterSpacing = cs.letterSpacing;
                probe.textContent = "0".repeat(100);
                line.parentElement.appendChild(probe);
                const charWidth = (probe.getBoundingClientRect().width / 100) || 8;
                probe.remove();
                const panelStyle = window.getComputedStyle(panel);
                const contentPx = panel.clientWidth
                    - (parseFloat(panelStyle.paddingLeft) || 0)
                    - (parseFloat(panelStyle.paddingRight) || 0);
                if (!(contentPx > 50)) return;
                const contentCols = Math.floor(contentPx / charWidth);
                // getPortalInspectorContentWidth hands the selector paneWidth-6
                // on mobile, so publishing contentCols+6 makes the selector see
                // exactly what the pane measured.
                const paneCols = contentCols + 6;
                const currentCols = controller.getState().ui.layout?.viewportWidth ?? 120;
                if (Math.abs(paneCols - currentCols) <= 2) return;
                controller.dispatch({ type: "ui/viewport", width: paneCols, height: null });
            } catch {
                // Measurement is best-effort; the publish path still stands.
            }
        });
        return () => {
            if (clampFrameRef.current) cancelAnimationFrame(clampFrameRef.current);
        };
    }, [controller, mobile, viewState.inspectorTab, viewState.activeSessionId, fontsLoadedSeq]);

    if (viewState.inspectorTab === "files" && !inspector.disabled) {
        return React.createElement(FilesPane, { controller, focused: viewState.focused, mobile });
    }

    const actions = [];
    if (viewState.inspectorTab === "logs") {
        actions.push(React.createElement(IconButton, {
            key: "tail",
            icon: viewState.logsTailing ? "■" : "⇣",
            label: viewState.logsTailing ? "Stop tailing" : "Tail (follow)",
            active: viewState.logsTailing,
            onClick: () => controller.handleCommand(UI_COMMANDS.TOGGLE_LOG_TAIL).catch(() => {}),
        }));
        actions.push(React.createElement(IconButton, {
            key: "filter",
            // Same funnel as the session and artifact filters — filtering should
            // look identical wherever it appears.
            icon: React.createElement(FunnelGlyph),
            label: "Filter",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_LOG_FILTER).catch(() => {}),
        }));
    } else if (viewState.inspectorTab === "history") {
        actions.push(React.createElement(IconButton, {
            key: "refresh",
            icon: "↻",
            label: "Refresh",
            onClick: () => controller.handleCommand(UI_COMMANDS.REFRESH_EXECUTION_HISTORY).catch(() => {}),
        }));
        actions.push(React.createElement(IconButton, {
            key: "save",
            icon: "⇩",
            label: "Export as artifact",
            onClick: () => controller.handleCommand(UI_COMMANDS.EXPORT_EXECUTION_HISTORY).catch(() => {}),
        }));
    } else if (viewState.inspectorTab === "stats") {
        const STATS_MODE_ICONS = { session: "◉", fleet: "⬢", users: "⚇" };
        for (const mode of ["session", "fleet", "users"]) {
            actions.push(React.createElement(IconButton, {
                key: `stats-view:${mode}`,
                icon: STATS_MODE_ICONS[mode],
                label: `${mode.replace(/^./u, (char) => char.toUpperCase())} stats`,
                active: viewState.statsViewMode === mode,
                onClick: () => controller.setStatsViewMode(mode),
            }));
        }
    }

    const panelActions = extraActions
        ? actions.concat(extraActions)
        : actions;

    return React.createElement(ScrollLinesPanel, {
        controller,
        title: inspector.title,
        color: "magenta",
        focused: viewState.focused,
        actions: panelActions,
        topContent: React.createElement(InspectorTabs, { activeTab: inspector.activeTab, controller }),
        stickyLines: inspector.stickyLines || [],
        lines: inspector.lines,
        renderBody: inspector.activeTab === "sequence"
            ? renderSequenceBody
            : inspector.activeTab === "nodes" ? renderNodeMapBody : null,
        scrollOffset: viewState.scroll,
        scrollMode: inspector.activeTab === "sequence"
            ? "bottom"
            : inspector.activeTab === "logs" && viewState.followBottom
                ? "bottom"
                : "top",
        stickyBottom: inspector.activeTab === "logs",
        paneKey: "inspector",
        panelRef,
        className: inspector.activeTab === "history" || inspector.activeTab === "logs" ? "is-wrapped" : "is-preserve",
        panelClassName: `ps-inspector-pane${inspector.activeTab === "sequence" ? " has-preserved-sticky" : ""}${panelClassName ? ` ${panelClassName}` : ""}`.trim(),
    });
}

function ActivityPane({ controller, panelClassName = "", extraActions = null, topContent = null, forceActivity = false }) {
    const viewState = useControllerSelector(controller, (state) => {
        const activeSessionId = state.sessions.activeSessionId;
        const layout = computeStateLayout(state);
        const maxLines = Math.max(3, layout.activityPaneHeight - 2);
        return {
            activeSessionId,
            activeSession: activeSessionId ? state.sessions.byId[activeSessionId] || null : null,
            activeHistory: activeSessionId ? state.history.bySessionId.get(activeSessionId) || null : null,
            focused: state.ui.focusRegion === "activity",
            scroll: state.ui.scroll.activity,
            followBottom: state.ui.followBottom?.activity !== false,
            maxLines,
            // Node-scoped mode (a node picked in the Node Map) turns this pane
            // into the WORKER DETAILS panel, which needs the registry, the
            // selection, and every session/history — not just the active one.
            nodeMapSelectedNode: state.ui.nodeMapSelectedNode,
            adminWorkers: state.admin?.workers,
            branding: state.branding,
            sessionsById: state.sessions.byId,
            sessionsFlat: state.sessions.flat,
            historyBySessionId: state.history.bySessionId,
            inspectorTab: state.ui.inspectorTab,
        };
    }, shallowEqualObject);
    // On the Node Map tab this pane IS the worker-details pane; Activity
    // returns the moment the inspector shows anything else.
    const nodeMode = !forceActivity && viewState.inspectorTab === "nodes";
    const selectorState = React.useMemo(() => ({
        branding: viewState.branding,
        admin: { workers: viewState.adminWorkers },
        ui: { nodeMapSelectedNode: viewState.nodeMapSelectedNode },
        sessions: {
            activeSessionId: viewState.activeSessionId,
            byId: nodeMode
                ? viewState.sessionsById
                : (viewState.activeSessionId && viewState.activeSession
                    ? { [viewState.activeSessionId]: viewState.activeSession }
                    : {}),
            flat: viewState.sessionsFlat,
        },
        history: {
            bySessionId: nodeMode
                ? viewState.historyBySessionId
                : (viewState.activeSessionId && viewState.activeHistory
                    ? new Map([[viewState.activeSessionId, viewState.activeHistory]])
                    : new Map()),
        },
    }), [
        nodeMode,
        viewState.activeHistory, viewState.activeSession, viewState.activeSessionId,
        viewState.adminWorkers, viewState.branding, viewState.historyBySessionId,
        viewState.nodeMapSelectedNode, viewState.sessionsById, viewState.sessionsFlat,
    ]);
    const activity = React.useMemo(
        () => (nodeMode
            ? selectWorkerDetailsPane(selectorState)
            : selectActivityPane(selectorState, viewState.maxLines)),
        [nodeMode, selectorState, viewState.maxLines],
    );

    return React.createElement(ScrollLinesPanel, {
        controller,
        title: activity.title,
        color: "gray",
        focused: viewState.focused,
        actions: extraActions,
        topContent,
        lines: activity.lines,
        scrollOffset: viewState.scroll,
        scrollMode: viewState.followBottom ? "bottom" : "top",
        stickyBottom: true,
        paneKey: "activity",
        className: "is-wrapped",
        // Stable identity class so styling can target the activity surface
        // without depending on which slot rendered it.
        panelClassName: `ps-activity-pane${panelClassName ? ` ${panelClassName}` : ""}`,
    });
}

const CHAT_FOCUS_PANES = [
    { id: "sessions", label: "Sessions", side: "left" },
    { id: "inspector", label: "Inspector", side: "right" },
    { id: "activity", label: "Activity", side: "right" },
];

function ChatFocusOverlay({ controller, pane, onClose, mobile = false }) {
    if (!pane) return null;

    let content = null;
    if (pane === "sessions") {
        // No close button: the rail's own Sessions toggle already closes this,
        // and a second ✕ crowded a header that already carries five actions.
        content = React.createElement(SessionPane, {
            controller,
            panelClassName: "ps-chat-focus-pane",
            structuredRows: mobile,
        });
    } else if (pane === "inspector") {
        content = React.createElement(InspectorPane, {
            controller,
            mobile: false,
            panelClassName: "ps-chat-focus-pane",
            extraActions: React.createElement("button", {
                type: "button",
                className: "ps-mini-button ps-overlay-close",
                onClick: onClose,
                "aria-label": "Close",
                title: "Close",
            }, "✕"),
        });
    } else if (pane === "activity") {
        content = React.createElement(ActivityPane, {
            controller,
            panelClassName: "ps-chat-focus-pane",
            extraActions: React.createElement("button", {
                type: "button",
                className: "ps-mini-button ps-overlay-close",
                onClick: onClose,
                "aria-label": "Close",
                title: "Close",
            }, "✕"),
        });
    }

    const paneMeta = CHAT_FOCUS_PANES.find((entry) => entry.id === pane);
    return React.createElement("div", {
        className: `ps-chat-focus-overlay${paneMeta?.side === "left" ? " is-left" : " is-right"}`,
    }, content);
}

const EMPTY_ARRAY = Object.freeze([]);

function formatAttachmentSize(sizeBytes) {
    const bytes = Number(sizeBytes) || 0;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

const TURN_CONTROL_NOTICE_TEXT = {
    no_turn: "No running turn accepts steering. Sending the text as a message…",
    legacy_turn: "This turn does not accept steering. Sending the text as a message…",
    not_found: "The session was not found.",
    too_many: "Too many open steers on this turn. Try again when the turn ends.",
    request_id_reused: "This request id was already used for a different request.",
    steering_disabled: "Steering is not enabled for you.",
    forbidden: "You need write access to this session.",
    too_long: "The text is too long.",
    no_active_turn: "No running turn to stop.",
    timeout: "Stop sent; the turn has not stopped yet.",
    stop_pending: "Stop accepted; waiting for the turn to stop.",
    unconfirmed: "The request may not have reached the server. Retry sends the same request again.",
    fallback_sent: "No running turn accepts steering, so the text was sent as a message.",
    fallback_failed: "No running turn accepts steering, and sending the text as a message failed.",
    error: "The request failed.",
};

/**
 * The inline notice for every Stop/Steer answer that was not simply
 * accepted: refusals, the message fallback and failures. An unconfirmed
 * request offers Retry, which resends the same request id.
 */
function TurnControlNotice({ controller, notice, sessionId }) {
    const reason = notice.reason || "error";
    // One steer request at a time: a steer Retry waits for the one in flight.
    const otherSteerSending = useControllerSelector(controller, (state) => notice.kind !== "stop" && selectSteerAction(state, sessionId).sending);
    const text = TURN_CONTROL_NOTICE_TEXT[reason] || TURN_CONTROL_NOTICE_TEXT.error;
    return React.createElement("div", {
        className: `ps-control-notice is-${reason}`,
        role: "status",
        "data-testid": "control-notice",
        "data-kind": notice.kind || "steer",
        "data-reason": reason,
    },
    React.createElement("span", { className: "ps-control-notice-text" },
        `${notice.kind === "stop" ? "Stop" : "Steer"}: ${text}`),
    reason === "unconfirmed"
        ? React.createElement("button", {
            type: "button",
            className: "ps-mini-button",
            "data-testid": "control-retry-button",
            "data-request-id": notice.requestId || undefined,
            disabled: otherSteerSending,
            onPointerDown: (event) => event.preventDefault(),
            onClick: () => { controller.retryTurnControl(notice.kind, sessionId).catch(() => {}); },
        }, "Retry")
        : null,
    React.createElement("button", {
        type: "button",
        className: "ps-mini-button ps-control-notice-dismiss",
        "aria-label": "Dismiss",
        title: reason === "unconfirmed" ? "Dismiss (gives the request up; steer text is kept)" : "Dismiss",
        onPointerDown: (event) => event.preventDefault(),
        onClick: () => controller.dismissTurnControlNotice(sessionId, notice.kind === "stop" ? "stop" : "steer"),
    }, "✕"));
}

/**
 * Steer text that was not delivered and could not go back into the composer
 * (the composer had a new draft, another session was open, or an outbox
 * message was selected). It stays until Restore or Discard.
 */
function KeptSteerText({ controller, kept, sessionId }) {
    const latest = kept[kept.length - 1]?.text || "";
    const preview = latest.length > 80 ? `${latest.slice(0, 79)}…` : latest;
    return React.createElement("div", { className: "ps-control-notice is-kept", role: "status", "data-testid": "control-kept-text", "data-count": String(kept.length) },
        React.createElement("span", { className: "ps-control-notice-text" },
            `Steer text kept${kept.length > 1 ? ` (${kept.length})` : ""}: “${preview}”`),
        React.createElement("button", {
            type: "button",
            className: "ps-mini-button",
            "data-testid": "control-restore-button",
            title: "Put the kept steer text back into the composer, after your draft",
            onPointerDown: (event) => event.preventDefault(),
            onClick: () => controller.restoreTurnControlText(sessionId),
        }, "Restore"),
        React.createElement("button", {
            type: "button",
            className: "ps-mini-button",
            title: "Discard the kept steer text",
            onPointerDown: (event) => event.preventDefault(),
            onClick: () => controller.discardTurnControlText(sessionId),
        }, "Discard"));
}

/**
 * The turn status, with no visible pixels: a hidden status element whose
 * accessible name and attributes carry it for screen readers and tests.
 */
function TurnStateStatus({ turnState, acceptsControls, stopping }) {
    const label = selectTurnStateLabel({ status: turnState, acceptsControls, stopping });
    return React.createElement("span", {
        className: "ps-sr-only",
        role: "status",
        "aria-label": label,
        "data-testid": "session-turn-state",
        "data-turn-state": turnState,
        "data-accepts-controls": acceptsControls ? "true" : "false",
    }, label);
}

/**
 * The phone's blue button while a turn accepts steering (phones have no
 * separate Steer button). A tap steers what the composer holds: the typed
 * text, or with an empty box every queued message (the count shows). With
 * typed text a hold opens "Steer now" (lit) and "Queue" above it
 * (nextSteerHold); from the keyboard, Enter or Space steers and ArrowUp (or
 * the context-menu key) opens the menu, where the arrows move and Enter
 * picks. The browser's own long-press menu and text selection are
 * suppressed on it.
 */
function SteerSendButton({ steer, canHold, onSteer, onQueue }) {
    const buttonRef = React.useRef(null);
    const menuRef = React.useRef(null);
    const holdRef = React.useRef({ phase: "idle" });
    const timerRef = React.useRef(null);
    // The menu was opened from the keyboard: it takes the focus on its lit
    // item, and gives it to the composer input when it closes (before the
    // action, which can replace this button).
    const keyboardMenuRef = React.useRef(false);
    const [hold, setHold] = React.useState(holdRef.current);
    const apply = React.useCallback((event) => {
        const next = nextSteerHold(holdRef.current, event);
        holdRef.current = next.state;
        setHold(next.state);
        if (next.state.phase === "idle" && keyboardMenuRef.current) {
            keyboardMenuRef.current = false;
            buttonRef.current?.closest(".ps-prompt-shell")?.querySelector("textarea")?.focus();
        }
        if (next.action === "steer") onSteer();
        else if (next.action === "queue") onQueue();
    }, [onSteer, onQueue]);
    const clearTimer = () => { clearTimeout(timerRef.current); timerRef.current = null; };
    React.useEffect(() => clearTimer, []);
    const overAt = (event) => {
        const node = document.elementFromPoint(event.clientX, event.clientY);
        const item = node?.closest?.("[data-hold-item]");
        if (item && menuRef.current?.contains(item)) return item.getAttribute("data-hold-item");
        return buttonRef.current && buttonRef.current.contains(node) ? "button" : null;
    };
    const open = hold.phase === "open";
    React.useEffect(() => {
        if (open && keyboardMenuRef.current) menuRef.current?.querySelector(`[data-hold-item="${holdRef.current.highlight || "steer"}"]`)?.focus();
    }, [open]);
    const onMenuKeyDown = (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const item = holdRef.current.highlight === "queue" ? "steer" : "queue";
        apply({ type: "move", over: item });
        menuRef.current?.querySelector(`[data-hold-item="${item}"]`)?.focus();
    };
    // A press or tap anywhere else closes the menu; nothing is sent.
    React.useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
            if (menuRef.current?.contains(event.target) || buttonRef.current?.contains(event.target)) return;
            apply({ type: "dismiss" });
        };
        const onKeyDown = (event) => { if (event.key === "Escape") apply({ type: "dismiss" }); };
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
        };
    }, [open, apply]);
    const ready = steer.state === "ready";
    return React.createElement("span", { className: "ps-steer-send" },
        open
            ? React.createElement("div", { ref: menuRef, className: "ps-steer-hold-menu", role: "menu", "aria-label": "Steer or queue", "data-testid": "steer-hold-menu", onKeyDown: onMenuKeyDown },
                [["steer", "↪", "Steer now", "into the running turn"], ["queue", "+", "Queue", "runs after this turn"]].map(([item, mark, title, sub]) => (
                    React.createElement("button", {
                        key: item,
                        type: "button",
                        role: "menuitem",
                        className: `ps-steer-hold-item${hold.highlight === item ? " is-lit" : ""}`,
                        "data-hold-item": item,
                        "data-testid": `steer-hold-${item}`,
                        onPointerDown: (event) => event.preventDefault(),
                        onClick: () => apply({ type: "pick", item }),
                    },
                    React.createElement("span", { className: "ps-steer-hold-mark", "aria-hidden": true }, mark),
                    React.createElement("span", { className: "ps-steer-hold-title" }, title),
                    React.createElement("span", { className: "ps-steer-hold-sub" }, sub)))))
            : null,
        React.createElement("button", {
            ref: buttonRef,
            type: "button",
            className: `ps-send-button is-inline is-steer${canHold ? " can-hold" : ""}${steer.state === "sending" ? " is-sending" : ""}`,
            "data-testid": "composer-send",
            "data-action": "steer",
            "data-state": steer.state,
            "data-steer-target": steer.target,
            "data-count": steer.count || undefined,
            disabled: !ready,
            title: steer.title,
            "aria-label": canHold ? "Steer now, hold for Queue" : steer.title,
            "aria-haspopup": canHold ? "menu" : undefined,
            "aria-expanded": canHold ? (open ? "true" : "false") : undefined,
            onContextMenu: (event) => event.preventDefault(),
            onPointerDown: (event) => {
                // Keeps focus (and the phone keyboard) in the composer.
                event.preventDefault();
                if (open) return;
                try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
                apply({ type: "down", canHold });
                clearTimer();
                if (canHold) timerRef.current = setTimeout(() => apply({ type: "hold" }), STEER_HOLD_MS);
            },
            onPointerMove: (event) => { if (holdRef.current.phase === "open") apply({ type: "move", over: overAt(event) }); },
            onPointerUp: (event) => { clearTimer(); apply({ type: "up", over: overAt(event) }); },
            onPointerCancel: () => { clearTimer(); apply({ type: "cancel" }); },
            // Keyboard activation (no pointer): steer.
            onClick: (event) => { if (event.detail === 0) onSteer(); },
            onKeyDown: (event) => {
                if (!canHold || open || !(event.key === "ArrowUp" || event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
                event.preventDefault();
                keyboardMenuRef.current = true;
                apply({ type: "open" });
            },
        }, "↪", steer.count ? React.createElement("span", { className: "ps-steer-count" }, steer.count) : null));
}

/** The busy Send content during a composer upload: a turning glyph, and a label where it fits. */
function UploadSpinner({ label }) {
    const frame = useSpinnerFrame(true);
    return React.createElement(React.Fragment, null,
        React.createElement("span", { className: "ps-send-spinner", "aria-hidden": true }, frame),
        label ? React.createElement("span", { className: "ps-send-busy-label" }, label) : null);
}

function PromptComposer({ controller, mobile, compact = false, active = true, onAfterSend = null, autoFocus = true }) {
    const promptState = useControllerSelector(controller, (state) => {
        const activeSessionId = state.sessions.activeSessionId;
        const activeSession = activeSessionId ? state.sessions.byId[activeSessionId] || null : null;
        const outbox = activeSessionId && state.outbox?.bySessionId?.[activeSessionId]
            ? state.outbox.bySessionId[activeSessionId]
            : [];
        const turnControl = selectTurnControlView(state, activeSessionId);
        const steerAction = selectSteerAction(state, activeSessionId);
        return {
            sessionId: activeSessionId || null,
            value: state.ui.prompt,
            cursor: state.ui.promptCursor,
            focused: state.ui.focusRegion === "prompt",
            modalOpen: Boolean(state.ui.modal),
            answerMode: Boolean(activeSession?.pendingQuestion?.question),
            canStopTurn: canStopSessionTurn(activeSession),
            turnState: turnControl.turnState,
            acceptsControls: turnControl.acceptsControls,
            steerAvailable: steerAction.available,
            steerTarget: steerAction.target,
            steerCount: steerAction.count,
            steerBlocked: steerAction.blocked,
            steerSending: steerAction.sending,
            stopPhase: turnControl.stop?.phase || null,
            steerNotice: turnControl.steerNotice,
            stopNotice: turnControl.stopNotice,
            keptSteers: turnControl.kept,
            hasOutbox: outbox.some((item) => item?.phase !== "undelivered"),
            uploading: selectPromptUploadInFlight(state, activeSessionId || null),
            hasPendingOutbox: outbox.some((item) => item?.phase === "pending"),
            pendingCount: outbox.filter((item) => item?.phase === "pending").length,
            editingPending: state.ui.promptEdit?.sessionId === activeSessionId,
            selectedOutboxPhase: state.ui.promptEdit?.sessionId === activeSessionId
                ? state.ui.promptEdit?.phase || null
                : null,
            // Raw reference (stable across renders) — image entries are
            // filtered at render time so the shallow-equal selector holds.
            promptAttachments: state.ui.promptAttachments || EMPTY_ARRAY,
        };
    }, shallowEqualObject);
    const inputRef = React.useRef(null);
    const shellRef = React.useRef(null);
    const attachInputRef = React.useRef(null);
    const [dragOver, setDragOver] = React.useState(false);
    // A narrow composer (the zen rail) takes the phone's layout: no "you"
    // label and the short hint. Beside a label and three buttons, the input
    // was ~140px wide and the long hint wrapped it to four lines. Measured
    // on the shell, whose width the label does not change.
    const [narrow, setNarrow] = React.useState(false);
    React.useLayoutEffect(() => {
        const node = shellRef.current;
        if (!node || typeof ResizeObserver === "undefined") return undefined;
        const update = () => setNarrow(node.clientWidth > 0 && node.clientWidth < COMPOSER_NARROW_PX);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const phone = useMediaQuery(PHONE_MEDIA_QUERY);
    const touchKeyboard = useMediaQuery(TOUCH_KEYBOARD_MEDIA_QUERY);
    const selectedQueued = promptState.selectedOutboxPhase === "queued";
    const selectedCancelling = promptState.selectedOutboxPhase === "cancelling";
    const selectedReadOnly = selectedQueued || selectedCancelling;
    const placeholder = (mobile || narrow) && !promptState.editingPending ? (promptState.answerMode ? "Answer…" : "Message…") : promptState.answerMode
        ? "Type an answer and press Enter"
        : promptState.editingPending
            ? selectedCancelling
                ? "Cancellation requested"
                : selectedQueued
                    ? "Queued message selected"
                    : "Edit the pending message, then send or cancel it"
            : promptState.hasOutbox
                ? "Type a message and press Enter to queue it behind the pending batch"
                : "Type a message and press Enter";

    // Auto-grow: one line idle, sized to the RENDERED content (scrollHeight
    // sees soft wrap; counting "\n" does not). CSS max-height provides the
    // cap, after which the textarea scrolls internally. The measurement
    // zeroes the height first — NOT "auto": iOS Safari keeps a textarea's
    // scrollHeight at its high-water mark under "auto", so a box that grew
    // never shrank back after the text was sent or deleted.
    //
    // The zero-then-measure is two synchronous full-page layouts, and it ran
    // on EVERY keystroke. It is only needed when the box may have to shrink
    // (text removed, width changed). While text is being added the box can
    // only grow, and "does the content overflow the box" is one layout read.
    const lastPromptLengthRef = React.useRef(-1);
    const growInput = React.useCallback((force = false) => {
        const node = inputRef.current;
        if (!node) return;
        if (!force && node.scrollHeight <= node.clientHeight) return;
        node.style.height = "0px";
        node.style.height = `${node.scrollHeight + 2}px`;
    }, []);
    React.useLayoutEffect(() => {
        const length = String(promptState.value || "").length;
        // Equal length can still drop a wrapped line (a selection replaced by
        // as many characters), so only strict growth takes the cheap path.
        // The first character also replaces the placeholder, which may have
        // wrapped to more lines than the text needs.
        const mayHaveShrunk = length <= lastPromptLengthRef.current || lastPromptLengthRef.current === 0;
        lastPromptLengthRef.current = length;
        growInput(mayHaveShrunk || length === 0);
        // Empty textareas measure their placeholder too. Send briefly shows
        // the long outbox hint; acknowledgement shortens it without changing
        // the value or width, so neither input nor ResizeObserver will fire.
    }, [growInput, promptState.value, placeholder]);
    React.useEffect(() => {
        // Width changes re-wrap the content; re-measure on viewport resizes
        // (covers rotation and the on-screen keyboard shrinking the pane).
        const onResize = () => growInput(true);
        window.addEventListener("resize", onResize);
        // A pane-splitter drag or a font-size change re-wraps the text with
        // no window resize; watch the box itself.
        const node = inputRef.current;
        let frame = 0;
        const observer = node && typeof ResizeObserver !== "undefined"
            ? new ResizeObserver(() => {
                // growInput writes the same box's height. Defer those writes
                // out of ResizeObserver delivery to prevent WebKit's resize
                // loop error when a narrow pane wraps the placeholder.
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(() => growInput(true));
            })
            : null;
        if (observer && node) observer.observe(node);
        return () => {
            window.removeEventListener("resize", onResize);
            observer?.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [growInput]);

    const canAttachImages = typeof controller.transport?.supportsPromptImageAttachments === "function"
        && controller.transport.supportsPromptImageAttachments()
        && typeof controller.transport?.uploadArtifactFromFile === "function";
    const canAttachArtifacts = typeof controller.transport?.uploadPromptArtifactFromFile === "function";
    const canAttachFiles = canAttachImages || canAttachArtifacts;
    const imageAttachments = canAttachImages
        ? promptState.promptAttachments.filter((a) => a?.kind === "image")
        : EMPTY_ARRAY;

    // Object URLs for chip thumbnails — created per staged File, revoked when
    // the chip leaves (send/remove) or the composer unmounts.
    const thumbUrlsRef = React.useRef(new Map());
    React.useEffect(() => {
        const urls = thumbUrlsRef.current;
        const liveFiles = new Set(imageAttachments.map((a) => a.file));
        for (const [file, url] of urls) {
            if (!liveFiles.has(file)) {
                URL.revokeObjectURL(url);
                urls.delete(file);
            }
        }
        for (const attachment of imageAttachments) {
            if (attachment.file && !urls.has(attachment.file)) {
                try {
                    urls.set(attachment.file, URL.createObjectURL(attachment.file));
                } catch { /* thumbnail is a nicety — the chip still renders */ }
            }
        }
    }, [imageAttachments]);
    React.useEffect(() => () => {
        for (const url of thumbUrlsRef.current.values()) URL.revokeObjectURL(url);
        thumbUrlsRef.current.clear();
    }, []);

    const stageImageFiles = React.useCallback((files) => {
        if (!canAttachImages) return 0;
        const list = Array.from(files || []).filter((file) => classifyPromptImageContentType(file));
        if (list.length === 0) return 0;
        const result = controller.addPendingImageFiles(list);
        return result?.accepted || 0;
    }, [controller, canAttachImages]);

    const attachComposerFiles = React.useCallback(async (files) => {
        if (!canAttachFiles) return;
        const sourceState = controller.getState();
        const sourceSessionId = sourceState.sessions.activeSessionId;
        if (sourceState.ui.promptEdit) {
            controller.setSessionStatus(
                sourceSessionId,
                "Finish editing the selected queued message before attaching files",
            );
            return;
        }
        const { images, artifacts } = partitionPromptFiles(
            files,
            canAttachImages ? classifyPromptImageContentType : () => null,
        );
        if (images.length === 0 && artifacts.length === 0) return;
        const imageResult = images.length > 0
            ? controller.addPendingImageFiles(images, {
                suppressStatus: artifacts.length > 0,
                sessionId: sourceSessionId,
            })
            : null;
        if (artifacts.length > 0) {
            if (!canAttachArtifacts) {
                controller.setSessionStatus(
                    sourceSessionId,
                    "Collision-safe composer file uploads are not supported by this connection",
                );
                return;
            }
            await controller.uploadPromptAttachmentFiles(artifacts, {
                rejectedImages: imageResult?.rejected || [],
            });
        }
    }, [controller, canAttachFiles, canAttachImages, canAttachArtifacts]);

    // Whether a ui.modal was open when the effect below last ran, to see one close.
    const modalWasOpenRef = React.useRef(false);
    React.useEffect(() => {
        const modalClosed = modalWasOpenRef.current && !promptState.modalOpen;
        modalWasOpenRef.current = promptState.modalOpen;
        const inputNode = inputRef.current;
        if (!active || promptState.modalOpen || !promptState.focused || !inputNode) return;
        if (document.activeElement !== inputNode) {
            if (!autoFocus || (typeof autoFocus === "function" && !autoFocus())) return;
            // Programmatic focus pops the on-screen keyboard on touch devices;
            // there, focus only ever comes from the user's own tap.
            if (mobile) return;
            // A closing dialog has just given focus back to the control that
            // opened it (ModalDialog, the confirm box): leave it there.
            if (focusGivenBack(modalClosed)) return;
            try {
                inputNode.focus({ preventScroll: true });
            } catch {
                inputNode.focus();
            }
        }
        // Apply the model's caret ONLY when it disagrees with the DOM — that
        // is a programmatic intervention (pending-message recall, reference
        // autocomplete insert, draft restore). While the user edits, the DOM
        // is the source of truth and onSelect/onChange mirror it into state;
        // unconditionally echoing state back used to collapse in-progress
        // backward selections (mouse drag right-to-left, Shift+Left, and the
        // start handle of a touch selection).
        if (inputNode.value === promptState.value && inputNode.selectionStart !== promptState.cursor) {
            inputNode.setSelectionRange(promptState.cursor, promptState.cursor);
        }
    }, [active, mobile, autoFocus, promptState.cursor, promptState.value, promptState.focused, promptState.modalOpen]);

    const sendPrompt = React.useCallback(() => {
        // The send cue confirms something will go out: text, a staged image,
        // or a queued batch that an empty send flushes. An empty send is silent.
        const sendState = controller.getState();
        const sendSessionId = sendState.sessions.activeSessionId;
        // Editing a message that is already queued or being cancelled only
        // closes the editor: nothing goes out.
        const promptEdit = sendSessionId ? controller.getPromptEditSessionMatch?.(sendSessionId) : null;
        const editedPhase = promptEdit
            ? controller.getSessionOutbox?.(sendSessionId)?.find((item) => item.id === promptEdit.itemId)?.phase
            : null;
        const willSend = editedPhase !== "queued" && editedPhase !== "cancelling" && (
            String(sendState.ui.prompt || "").trim()
            || controller.getPromptAttachments?.().some((attachment) => attachment?.kind === "image")
            || (sendSessionId && controller.getPendingOutboxItems?.(sendSessionId)?.length > 0));
        if (willSend) themeSoundPlayer().cue("send");
        controller.handleCommand(UI_COMMANDS.SEND_PROMPT)
            .catch(() => {})
            .finally(() => {
                onAfterSend?.();
            });
    }, [controller, onAfterSend]);

    const [stoppingTurn, setStoppingTurn] = React.useState(false);
    const stopTurn = React.useCallback(() => {
        setStoppingTurn(true);
        controller.handleCommand(UI_COMMANDS.STOP_TURN)
            .catch(() => {})
            .finally(() => setStoppingTurn(false));
    }, [controller]);
    const steerTurn = React.useCallback(() => {
        controller.handleCommand(UI_COMMANDS.STEER_TURN).catch(() => {});
    }, [controller]);
    const stopState = stoppingTurn || promptState.stopPhase === "sending" ? "stopping" : "ready";
    // What Steer acts on (selectSteerAction): the typed text, the selected
    // queued message, or with an empty box every queued message.
    const steer = {
        target: promptState.steerTarget,
        count: promptState.steerTarget === "queue" ? promptState.steerCount : 0,
        state: promptState.steerSending ? "sending"
            : promptState.steerTarget !== "none" && !promptState.steerBlocked ? "ready" : "disabled",
        title: promptState.steerBlocked
            || (promptState.steerTarget === "text" ? "Steer this text into the running turn now (Ctrl+T)"
                : promptState.steerTarget === "selected" ? "Steer this queued message into the running turn now (Ctrl+T)"
                    : promptState.steerTarget === "queue"
                        ? `Steer your ${promptState.steerCount} queued message${promptState.steerCount === 1 ? "" : "s"} now`
                        : "Type guidance to steer the running turn"),
    };
    const showSteer = promptState.steerAvailable || promptState.steerSending;
    // Phones have no separate Steer button: while a turn accepts steering the
    // blue button steers (a hold with typed text offers Queue). It stays the
    // plain send/queue button for staged images, a pending batch to send, or
    // a selected message.
    const phoneSteer = phone && showSteer && !promptState.editingPending && !promptState.uploading
        && imageAttachments.length === 0 && !(promptState.hasPendingOutbox && !promptState.value.trim());

    const cancelPending = React.useCallback(() => {
        if (controller.getState().ui.promptEdit) {
            if (typeof controller.cancelSelectedOutboxPrompt === "function") {
                controller.cancelSelectedOutboxPrompt().catch(() => {});
            } else {
                controller.cancelSelectedPendingPrompt();
            }
            return;
        }
        if (typeof controller.cancelLatestQueuedOutbox === "function") {
            controller.cancelLatestQueuedOutbox().catch(() => {});
        }
    }, [controller]);

    const sendLabel = promptState.editingPending || (promptState.hasPendingOutbox && !promptState.value.trim())
        ? "⇪"
        : promptState.hasOutbox
            ? "+"
            : "❯";

    return React.createElement("div", {
        ref: shellRef,
        className: `ps-prompt-shell${compact ? " is-compact" : ""}${mobile ? " is-mobile" : ""}${narrow && !compact && !mobile ? " is-narrow" : ""}${dragOver ? " is-drag-over" : ""}`,
        // Scopes the composer's turn-control selectors to this session (MoA
        // panels each have their own composer).
        "data-session-id": promptState.sessionId || undefined,
        ...(canAttachFiles ? {
            onDragOver: (event) => {
                if (hasFileDrag(event.dataTransfer)) {
                    event.preventDefault();
                    if (!promptState.editingPending) setDragOver(true);
                }
            },
            onDragLeave: (event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
            },
            onDrop: (event) => {
                setDragOver(false);
                handleComposerFileDrop(event, (files) => {
                    attachComposerFiles(files).catch(() => {});
                });
            },
        } : {}),
    },
        promptState.stopNotice
            ? React.createElement(TurnControlNotice, { controller, notice: promptState.stopNotice, sessionId: promptState.sessionId })
            : null,
        promptState.steerNotice
            ? React.createElement(TurnControlNotice, { controller, notice: promptState.steerNotice, sessionId: promptState.sessionId })
            : null,
        promptState.keptSteers.length > 0
            ? React.createElement(KeptSteerText, { controller, kept: promptState.keptSteers, sessionId: promptState.sessionId })
            : null,
        imageAttachments.length > 0
            ? React.createElement("div", { className: "ps-prompt-attachments" },
                imageAttachments.map((attachment, index) => {
                    const thumbUrl = attachment.file ? thumbUrlsRef.current.get(attachment.file) : null;
                    // No filename in the chip: pasted images all arrive as the
                    // browser's generic "image.png", and the name is replaced
                    // by a deterministic artifact name at send anyway. The
                    // thumbnail IS the identity; the name survives as a tooltip.
                    return React.createElement("div", {
                        key: `attach:${index}:${attachment.filename}`,
                        className: "ps-attach-chip",
                        title: `${attachment.filename} · ${formatAttachmentSize(attachment.sizeBytes)}`,
                    },
                        thumbUrl
                            ? React.createElement("img", { className: "ps-attach-thumb", src: thumbUrl, alt: attachment.filename })
                            : React.createElement("div", { className: "ps-attach-thumb is-placeholder" }, "🖼"),
                        React.createElement("div", { className: "ps-attach-size" }, formatAttachmentSize(attachment.sizeBytes)),
                        React.createElement("button", {
                            type: "button",
                            className: "ps-attach-remove",
                            title: `Remove ${attachment.filename}`,
                            "aria-label": `Remove attachment ${attachment.filename}`,
                            onClick: () => controller.removePendingImageAttachment(index),
                        }, "✕"));
                }))
            : null,
        // The label carries real mode signal (answer / queued / pending /
        // cancelling); only the idle "you" is a terminal-prompt affordance,
        // so it is tagged for the rich view to hide.
        (() => {
            const promptLabelText = promptState.answerMode ? "answer"
                : selectedCancelling ? "cancelling"
                : selectedQueued ? "queued"
                : promptState.editingPending ? "pending"
                : "you";
            return React.createElement("label", {
                className: `ps-prompt-label${promptLabelText === "you" ? " is-default" : ""}`,
            }, promptLabelText);
        })(),
        React.createElement("textarea", {
            ref: inputRef,
            className: "ps-prompt-input",
            "data-testid": "composer-input",
            // One line at rest; a layout effect grows it to the rendered
            // content and CSS max-height caps it. Never a manual resize grip.
            rows: 1,
            value: promptState.value,
            readOnly: selectedReadOnly,
            placeholder,
            // On a touch keyboard, Enter inserts a newline (the button sends) —
            // the keyboard must not advertise a send that will not happen.
            enterKeyHint: touchKeyboard ? "enter" : "send",
            onFocus: () => controller.setFocus("prompt"),
            onSelect: (event) => controller.setPromptCursor(event.currentTarget.selectionStart || 0),
            onChange: (event) => controller.setPrompt(event.currentTarget.value, event.currentTarget.selectionStart || event.currentTarget.value.length),
            // Ctrl/Cmd+V of a copied image (or iOS/Android long-press → Paste):
            // clipboardData.items carries the image file(s). preventDefault only
            // when we actually staged one, so text pastes are untouched.
            onPaste: canAttachImages
                ? (event) => handleImagePaste(event, stageImageFiles, {
                    classifyImage: classifyPromptImageContentType,
                })
                : undefined,
            onKeyDown: (event) => {
                if (event.key === "Tab" && !event.shiftKey && controller.acceptPromptReferenceAutocomplete()) {
                    event.preventDefault();
                    return;
                }
                // Arrow keys are NOT intercepted while text is edited: the
                // textarea's native cursor movement understands soft-wrapped
                // lines and goal columns; onSelect mirrors every move into the
                // shared model. (The old hijack routed through the host's
                // logical-line cursor and made Down jump whole paragraphs
                // inside wrapped text.) Only ↑ from an empty box selects the
                // latest queued message, and ↑/↓ cycle while one is selected
                // (↓ past the last leaves); phones have no selection.
                if (!phone && (event.key === "ArrowUp" || event.key === "ArrowDown")
                    && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
                    && (selectedReadOnly || (event.key === "ArrowUp" && !promptState.editingPending && !promptState.value))
                    && (event.key === "ArrowUp" ? controller.selectPreviousPendingPrompt() : controller.selectNextPendingPrompt())) {
                    event.preventDefault();
                    return;
                }
                if (event.key === "Escape" && promptState.editingPending) {
                    event.preventDefault();
                    if (selectedReadOnly) {
                        controller.exitPendingPromptEdit({ restoreDraft: true });
                        return;
                    }
                    cancelPending();
                    return;
                }
                if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !touchKeyboard) {
                    event.preventDefault();
                    if (promptState.uploading) return;
                    sendPrompt();
                }
            },
        }),
        React.createElement("div", { className: "ps-prompt-actions" },
            // The turn status has no visible pixels: a hidden status for
            // screen readers, and the stable selector the UX pass asserts.
            React.createElement(TurnStateStatus, {
                turnState: promptState.turnState,
                acceptsControls: promptState.acceptsControls,
                stopping: stopState === "stopping",
            }),
            // pointerdown preventDefault on every action keeps focus in the
            // textarea — on a phone, tapping Send must not collapse the
            // keyboard between messages.
            canAttachFiles && !compact && !promptState.editingPending
                ? React.createElement(React.Fragment, null,
                    React.createElement("input", {
                        ref: attachInputRef,
                        type: "file",
                        multiple: true,
                        className: "ps-hidden-file-input",
                        "aria-hidden": true,
                        tabIndex: -1,
                        onChange: (event) => {
                            attachComposerFiles(event.currentTarget.files).catch(() => {});
                            event.currentTarget.value = "";
                        },
                    }),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-mini-button ps-attach-button",
                        title: "Attach files (or paste images / drop files into the composer)",
                        "aria-label": "Attach files",
                        onPointerDown: (event) => event.preventDefault(),
                        onClick: () => attachInputRef.current?.click(),
                    }, "📎"))
                : null,
            // Phones have no per-message delete (no line selection there).
            promptState.editingPending && !selectedCancelling && !phone
                ? React.createElement("button", {
                    type: "button",
                    className: `ps-mini-button${selectedQueued ? " ps-queued-delete" : ""}`,
                    "data-testid": selectedQueued ? "queued-delete" : undefined,
                    title: selectedQueued ? "Delete this queued message (Esc to leave)" : "Cancel selected pending prompt",
                    "aria-label": selectedQueued ? "Delete this queued message" : "Cancel selected pending prompt",
                    onPointerDown: (event) => event.preventDefault(),
                    onClick: cancelPending,
                }, selectedQueued ? "✕" : "Cancel")
                : null,
            (promptState.canStopTurn || stopState === "stopping")
                ? React.createElement("button", {
                    type: "button",
                    className: `ps-stop-button${stopState === "stopping" ? " is-stopping" : ""}`,
                    title: "Stop the current turn (the session stays alive and returns to idle)",
                    "aria-label": "Stop the current turn",
                    "data-testid": "turn-stop-button",
                    "data-state": stopState,
                    disabled: stopState === "stopping",
                    onPointerDown: (event) => event.preventDefault(),
                    onClick: stopTurn,
                }, "■")
                : null,
            showSteer && !phone
                ? React.createElement("button", {
                    type: "button",
                    className: `ps-steer-button${steer.state === "sending" ? " is-sending" : ""}`,
                    title: steer.title,
                    "aria-label": steer.title,
                    "data-testid": "turn-steer-button",
                    "data-state": steer.state,
                    "data-steer-target": steer.target,
                    "data-count": steer.count || undefined,
                    disabled: steer.state !== "ready",
                    onPointerDown: (event) => event.preventDefault(),
                    onClick: steerTurn,
                }, React.createElement("span", { className: "ps-steer-arrow", "aria-hidden": true }, "↪"),
                steer.count ? React.createElement("span", { className: "ps-steer-count" }, steer.count) : null)
                : null,
            phoneSteer
                ? React.createElement(SteerSendButton, {
                    steer,
                    canHold: steer.target === "text",
                    onSteer: steerTurn,
                    onQueue: sendPrompt,
                })
                // While this session owns composer uploads, Send is busy and
                // the draft stays in place.
                : React.createElement("button", {
                type: "button",
                className: `ps-send-button${mobile ? " is-inline" : ""}${promptState.uploading ? " is-uploading" : ""}`,
                "data-testid": "composer-send",
                "data-action": "send",
                "data-state": promptState.uploading ? "uploading" : "ready",
                disabled: promptState.uploading,
                "aria-busy": promptState.uploading ? "true" : undefined,
                title: promptState.uploading
                    ? "Uploading attachments"
                    : promptState.editingPending || (promptState.hasPendingOutbox && !promptState.value.trim())
                        ? "Send all queued prompts"
                        : promptState.hasOutbox
                            ? "Queue prompt behind the pending batch"
                            : "Send prompt",
                "aria-label": promptState.uploading
                    ? "Uploading attachments"
                    : promptState.editingPending || (promptState.hasPendingOutbox && !promptState.value.trim())
                        ? "Send queued prompts"
                        : promptState.hasOutbox
                            ? "Queue prompt"
                            : "Send prompt",
                onPointerDown: (event) => event.preventDefault(),
                onClick: sendPrompt,
            }, promptState.uploading
                ? React.createElement(UploadSpinner, { label: mobile ? "" : "Uploading…" })
                : sendLabel),
        ),
    );
}

function StatusStrip({ controller }) {
    const status = useControllerSelector(controller, (state) => selectStatusBar(state), shallowEqualObject);
    return React.createElement("div", { className: "ps-status-strip" },
        React.createElement("div", { className: "ps-status-left" }, status.left),
        React.createElement("div", { className: "ps-status-right" }, status.right),
    );
}

// A compact icon button whose meaning is revealed on demand via a custom
// tooltip: desktop hover shows it after a fixed 1s (the native `title` delay is
// browser-controlled and too long); touch devices get a long-press tooltip
// (hold ~450ms to see the label, release to dismiss — the long-press does not
// fire onClick). aria-label carries the meaning for assistive tech.
const ICON_HOVER_TOOLTIP_MS = 1000;
function IconButton({ icon, label, onClick, disabled = false, active = false, pressed = undefined, className = "ps-toolbar-button" }) {
    // The tooltip is portaled to <body> so it escapes the toolbar/pane
    // overflow-clipping and stacking contexts (nested tooltips were hidden
    // behind, or bled through by, the panes). Coordinates are computed from
    // the button rect; it flips above when there's no room below.
    const [tip, setTip] = React.useState(null); // { x, y, placement } | null
    const btnRef = React.useRef(null);
    const tipRef = React.useRef(null);
    const timerRef = React.useRef(null);
    const longPressRef = React.useRef(false);

    // Measure wrapped text against the visual viewport, including the keyboard.
    React.useLayoutEffect(() => {
        if (!tip || !tipRef.current || !btnRef.current) return;
        const el = tipRef.current, viewport = window.visualViewport;
        const update = () => {
        const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
        const width = viewport?.width || window.innerWidth, height = viewport?.height || window.innerHeight;
        const margin = 6, r = btnRef.current.getBoundingClientRect();
        el.style.width = "max-content";
        el.style.maxWidth = `${Math.min(220, width - 2 * margin)}px`;
        el.style.maxHeight = `${height - 2 * margin}px`;
        const box = el.getBoundingClientRect();
        let below = tip.placement === "below";
        if (!below && r.top - box.height - margin < top) below = true;
        if (below && r.bottom + box.height + margin > top + height && r.top - box.height - margin >= top) below = false;
        const x = Math.max(left + margin, Math.min(r.left + r.width / 2 - box.width / 2, left + width - box.width - margin));
        const y = Math.max(top + margin, Math.min(below ? r.bottom + margin : r.top - box.height - margin, top + height - box.height - margin));
        el.style.transform = "none";
        el.style.left = `${x}px`; el.style.top = `${y}px`;
        };
        update(); viewport?.addEventListener("resize", update); viewport?.addEventListener("scroll", update);
        window.addEventListener("resize", update);
        return () => { viewport?.removeEventListener("resize", update); viewport?.removeEventListener("scroll", update); window.removeEventListener("resize", update); };
    }, [tip]);

    const reveal = (preferAbove = false) => {
        const el = btnRef.current;
        if (!el || typeof window === "undefined") return;
        const r = el.getBoundingClientRect();
        // Touch prefers ABOVE (the finger covers anything below the button);
        // hover prefers below. Either flips when there's no room.
        const below = preferAbove
            ? r.top - 44 < 0
            : r.bottom + 44 < window.innerHeight;
        setTip({
            x: r.left + r.width / 2,
            y: below ? r.bottom + 6 : r.top - 6,
            placement: below ? "below" : "above",
        });
    };

    // Touch and hover are handled through pointer events so each path can
    // filter on pointerType — the synthesized mouse events iOS fires after
    // touchend used to restart the hover timer and leave a ghost tooltip
    // stuck open (a finger never produces mouseleave).
    const hideTimerRef = React.useRef(null);
    const pressOriginRef = React.useRef(null);

    const startHover = (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(timerRef.current);
        clearTimeout(hideTimerRef.current);
        timerRef.current = setTimeout(reveal, ICON_HOVER_TOOLTIP_MS);
    };
    const endHover = (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(timerRef.current);
        clearTimeout(hideTimerRef.current);
        setTip(null);
    };
    const startPress = (e) => {
        if (e.pointerType === "mouse") return;
        longPressRef.current = false;
        pressOriginRef.current = { x: e.clientX, y: e.clientY };
        clearTimeout(timerRef.current);
        clearTimeout(hideTimerRef.current);
        timerRef.current = setTimeout(() => { longPressRef.current = true; reveal(true); }, 450);
    };
    const movePress = (e) => {
        // Fingers jitter during a long-press; only real movement (a scroll
        // intent) cancels. A hide-on-any-move here is what made the bubble
        // vanish mid-press.
        if (e.pointerType === "mouse" || !pressOriginRef.current) return;
        const dx = e.clientX - pressOriginRef.current.x;
        const dy = e.clientY - pressOriginRef.current.y;
        if (dx * dx + dy * dy > 100) {
            pressOriginRef.current = null;
            clearTimeout(timerRef.current);
            setTip(null);
        }
    };
    const endPress = (e) => {
        if (e.pointerType === "mouse") return;
        pressOriginRef.current = null;
        clearTimeout(timerRef.current);
        if (longPressRef.current) {
            // Long-press: keep the bubble up while pressed, then linger 3s
            // after the finger lifts.
            clearTimeout(hideTimerRef.current);
            hideTimerRef.current = setTimeout(() => setTip(null), 3000);
            // The suppressed click usually fires right after pointerup and
            // consumes the flag; clear it shortly after in case it never
            // arrives, so the NEXT tap isn't swallowed.
            setTimeout(() => { longPressRef.current = false; }, 250);
        } else {
            setTip(null);
        }
    };
    React.useEffect(() => () => {
        clearTimeout(timerRef.current);
        clearTimeout(hideTimerRef.current);
    }, []);

    const handleClick = (e) => {
        // Suppress the click that follows a long-press (tooltip reveal only).
        if (longPressRef.current) { longPressRef.current = false; e.preventDefault?.(); return; }
        if (!disabled) onClick?.(e);
    };

    // iOS fires contextmenu on long-press; without this (plus the
    // touch-callout/user-select CSS on .ps-icon-button) the system
    // loupe/copy/zoom callout opens on top of our tooltip.
    const handleContextMenu = (e) => { e.preventDefault?.(); };

    const tooltipNode = tip && typeof document !== "undefined" && document.body
        ? createPortal(
            React.createElement("span", {
                ref: tipRef,
                className: `ps-icon-tooltip is-${tip.placement}`,
                role: "tooltip",
                style: { left: `${tip.x}px`, top: `${tip.y}px` },
            }, label),
            document.body)
        : null;

    return React.createElement("button", {
        ref: btnRef,
        type: "button",
        className: `${className} ps-icon-button${active ? " is-active" : ""}`,
        onClick: handleClick,
        disabled,
        "aria-label": label,
        "aria-pressed": pressed,
        onPointerEnter: startHover,
        onPointerLeave: endHover,
        onPointerDown: startPress,
        onPointerMove: movePress,
        onPointerUp: endPress,
        onPointerCancel: endPress,
        onContextMenu: handleContextMenu,
    },
    React.createElement("span", { className: "ps-icon-button-glyph", "aria-hidden": "true" }, icon),
    tooltipNode);
}

/**
 * OF-S2-4 (C): while the Workflow panel is not on screen, the Workflow tab's session's definitions are read in the background,
 * so a definition made, a revision saved or a test run lights the Workflow button's dot: on arriving at the session, when the
 * session's status or its Workflows' statuses change (sessionLifecycleStamp, review F3: never for a mere row update; at most one
 * read every 5 s), and every WORKFLOW_LIFECYCLE_READ_MS. Never while the page is hidden; once when it is shown again. The
 * panel, when shown, reads them itself.
 */
function useWorkflowLifecycleReads(controller, active) {
    const ownerId = useControllerSelector(controller, (s) => selectWorkflowTabContext(s).ownerId);
    const stamp = useControllerSelector(controller, (s) => (ownerId ? sessionLifecycleStamp(s.sessions.byId, ownerId) : ""));
    const lastReadRef = React.useRef({ ownerId: null, at: 0 });
    const read = React.useCallback(() => {
        if (!ownerId || typeof controller.ensureSessionWorkflowDefinitions !== "function") return;
        if (typeof document !== "undefined" && document.hidden) return;
        lastReadRef.current = { ownerId, at: Date.now() };
        Promise.resolve(controller.ensureSessionWorkflowDefinitions(ownerId, { force: true })).catch(() => {});
    }, [controller, ownerId]);
    React.useEffect(() => {
        if (!active || !ownerId) return undefined;
        // OF-S2-4d: arriving at a session reads it once the selection settles (its panel may open on arrival), not per key while
        // the list is moved through; its own changes at most every 5 s.
        const timer = setTimeout(read, workflowDefinitionsReadDelay(ownerId, lastReadRef.current, SESSION_NAV_SETTLE_MS));
        return () => clearTimeout(timer);
    }, [active, ownerId, stamp, read]);
    React.useEffect(() => {
        if (!active || !ownerId) return undefined;
        const timer = setInterval(read, WORKFLOW_LIFECYCLE_READ_MS);
        const shown = () => { if (!document.hidden) read(); };
        document.addEventListener("visibilitychange", shown);
        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", shown);
        };
    }, [active, ownerId, read]);
}

// The narrowest the toolbar's left flank gets: room for the full-screen
// canvas controls (pane tabs, slot picker, zoom, zen, restore) at their
// smallest, so they never overlap the session controls.
const TOOLBAR_LEFT_FLANK_MIN_PX = 360;

function Toolbar({ controller, mobile, moa = null, viewNavigation = null, canvasPaneOpen = false, onToggleCanvasPane = null, onToggleWorkflowPane = null, mobilePane = "workspace", mobileDiagnosticsPane = "inspector", onSelectMobilePane = null, mobileSessionsOpen = false, onToggleMobileSessions = null }) {
    const [headerSlot, setHeaderSlot] = React.useState(null);
    React.useEffect(() => {
        if (typeof document === "undefined") return;
        // Desktop centres the toolbar in the portal header regardless of chat
        // view — the terminal view was spending a whole strip on it while the
        // rich view had already handed that row back to the panes. Mobile keeps
        // the inline strip; there is no header room for it on a phone.
        setHeaderSlot(!mobile ? document.getElementById("ps-header-toolbar-slot") : null);
    }, [mobile]);
    // The session controls sit in the middle of the SCREEN, not just of the
    // toolbar: the brand on the left and the account controls on the right
    // differ in width, so a toolbar centred between them is off-centre. The
    // two flanks get weights that put the middle group on the header's centre;
    // each flank still keeps room for its own content.
    const toolbarRef = React.useRef(null);
    // Layout effect and a synchronous observer: the weights land before the
    // header paints, so its controls never shift (or a MoA tab never
    // disappears) a frame after they appear.
    React.useLayoutEffect(() => {
        const bar = toolbarRef.current;
        if (mobile || !headerSlot || !bar || typeof ResizeObserver === "undefined") return undefined;
        const header = bar.closest(".portal-header");
        const place = () => {
            const nav = bar.querySelector(":scope > .ps-toolbar-navigation");
            const left = bar.querySelector(":scope > .ps-toolbar-side.is-left");
            const right = bar.querySelector(":scope > .ps-toolbar-side.is-right");
            if (!header || !nav || !left || !right) return;
            const h = header.getBoundingClientRect();
            const n = nav.getBoundingClientRect();
            // Weights are the flank widths in px: centring moves width from
            // one flank to the other. Only geometry decides them, never the
            // flanks' content, so Back / Forward stay put between screens.
            // The left flank keeps room for the full-screen canvas controls.
            // The brand is wider than the space right of the toolbar, so
            // centring only ever moves width to the right flank: it never
            // gets less than an even split would give it.
            const lw = left.getBoundingClientRect().width, rw = right.getBoundingClientRect().width;
            const total = lw + rw;
            const wanted = lw + (h.left + h.width / 2) - (n.left + n.width / 2);
            const l = Math.min(Math.max(TOOLBAR_LEFT_FLANK_MIN_PX, wanted), total / 2);
            const r = Math.max(1, total - l);
            if (Math.abs(l - lw) < 0.05) return;
            bar.style.setProperty("--ps-toolbar-left", `${l.toFixed(2)}fr`);
            bar.style.setProperty("--ps-toolbar-right", `${r.toFixed(2)}fr`);
        };
        // The header, the toolbar and the middle group are placed in the same
        // frame. The flanks are only watched for a later frame: placing changes
        // their size, and a same-frame notice for that would be a
        // ResizeObserver loop error.
        const nav = bar.querySelector(":scope > .ps-toolbar-navigation");
        const now = new ResizeObserver(place);
        for (const el of [header, bar, nav]) if (el) now.observe(el);
        let frame = 0;
        const later = new ResizeObserver(() => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); });
        for (const el of bar.querySelectorAll(":scope > .ps-toolbar-side")) later.observe(el);
        place();
        return () => { now.disconnect(); later.disconnect(); if (frame) cancelAnimationFrame(frame); };
    }, [mobile, headerSlot]);
    const adminVisible = useControllerSelector(controller, (state) => Boolean(state.admin?.visible));
    // The same panel is Settings for a plain user — their own providers,
    // default and packages — and the Admin Console for an admin, who also
    // gets shared providers, workers and every user's packages. Calling it
    // "Admin console" for someone who then finds nothing administrative in
    // it reads as something missing or broken.
    // Two sources, because they arrive at different times: the auth context
    // carries the role from sign-in, before the console has ever opened; the
    // admin profile carries it once it has. Reading only the profile left an
    // admin's toolbar saying "Settings" until the first open.
    const isAdminUser = useControllerSelector(controller, (state) => Boolean(
        state.admin?.profile?.isAdmin || state.auth?.authorization?.role === "admin",
    ));
    const consoleName = isAdminUser ? "admin console" : "settings";
    const budgetOpen = useControllerSelector(controller, (state) => Boolean(state.ui?.budgetOpen));
    // A session asking a question waits on the user; the phone's list button
    // carries the same corner dot the canvas button uses for unseen changes.
    const sessionWaiting = useControllerSelector(controller, (state) => Boolean(mobile
        && Object.values(state.sessions?.byId || {}).some((session) => session?.pendingQuestion?.question)));
    const canvasView = useControllerSelector(controller, selectCanvasView, shallowEqualObject);
    const diagnosticsOpen = useControllerSelector(controller, (s) => s?.ui?.diagnosticsOpen === true);
    // A Workflow shown in the middle has no full screen: the stored flag reads as off while one is (the Workflow tab has it).
    const canvasMaximized = useControllerSelector(controller, (s) => s?.ui?.canvasMaximized === true && !activeSessionIsWorkflow(s));
    // The artifact reader takes over the right side; while it is up, the
    // surface on screen is NOT the canvas, so the canvas toggle must not
    // read as active (its next press still shows the canvas).
    const artifactReaderOpen = useControllerSelector(controller, selectArtifactPaneShown);
    // Workflow Simplified (L1, L2): the right block shows the Workflow tab instead of the canvas. Owner, 2026-11-06T14:35Z
    // (F4): the Workflow button carries the canvas's dot, not a count: a Workflow needing the person (waiting for input, or
    // failed) changed since the Workflow panel last showed it; showing the panel clears it.
    const workflowSide = useControllerSelector(controller, (s) => shownSidePaneTab(s) === WORKFLOW_SIDE_TAB);
    const workflowTabOpen = workflowSide && (mobile ? canvasPaneOpen : canvasView.mode === "canvas" && !artifactReaderOpen);
    // OF-S2-4 (C): the dot is every lifecycle change of the session's definitions and Workflows (workflow-lifecycle.js).
    const workflowAttention = useControllerSelector(controller, (s) => workflowLifecycleNeedsAttention(s, selectWorkflowTabContext(s).ownerId)) && !workflowTabOpen;
    useWorkflowLifecycleReads(controller, !workflowTabOpen);

    // Icon-first toolbar: the glyph is the affordance, the label rides a
    // tooltip (desktop hover via title; mobile long-press via IconButton).
    const buttonDefs = [
        // Phone only, and leftmost: the session list slides over the chat.
        ...(mobile ? [{
            key: "sessions",
            icon: React.createElement(SessionListGlyph),
            label: mobileSessionsOpen ? "Hide the session list" : "Sessions",
            onClick: () => { if (onToggleMobileSessions) onToggleMobileSessions(); },
            active: mobileSessionsOpen,
            badge: sessionWaiting && !mobileSessionsOpen,
        }] : []),
        // ONE new-session button, and it opens the chooser. The plain "＋"
        // (default model, generic agent) and "＋⚙" (choose model, then agent)
        // were two buttons for one intent, and the pair cost a slot the phone
        // toolbar could not spare.
        {
            key: "new",
            icon: React.createElement(PlusGlyph),
            label: "New session — choose model and agent",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_MODEL_PICKER).catch(() => {}),
        },
        // On a phone the filter lives in the session list's own header, so
        // the list button costs the toolbar no width.
        ...(mobile ? [] : [{
            key: "filter",
            icon: React.createElement(FunnelGlyph),
            label: "Filter sessions",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_SESSION_FILTER).catch(() => {}),
        }]),
        {
            key: "theme",
            icon: React.createElement(ContrastGlyph),
            label: "Theme",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_THEME_PICKER).catch(() => {}),
        },
        // Canvas toggle, both device classes: the desktop flips the right
        // column, the phone lays the canvas over the chat transcript — one
        // affordance, one badge, and on the phone the ONLY way in or out (the
        // canvas itself carries no ✕ there). While the canvas is hidden, an
        // undisplayed revision lights the badge.
        {
            key: "canvas",
            icon: React.createElement(CanvasGlyph),
            label: (mobile ? canvasPaneOpen && !workflowSide : (canvasView.mode === "canvas" && !artifactReaderOpen && !workflowSide))
                ? "Hide the canvas"
                : "Show canvas",
            onClick: () => {
                // The Workflow tab and the canvas share the right block (L1): from the Workflow tab, Canvas shows the canvas.
                if (workflowSide) {
                    controller.dispatch({ type: "ui/sidePaneTab", tab: "canvas" });
                    if (workflowTabOpen) return;
                }
                if (mobile) {
                    if (onToggleCanvasPane) onToggleCanvasPane();
                    return;
                }
                // Desktop: the canvas is a column of its own now. Closing it
                // shows nothing in its place — Diagnostics has its own toggle.
                controller.dispatch({
                    type: "ui/canvasOpen",
                    open: canvasView.mode !== "canvas",
                    sessionId: canvasView.sessionId,
                    manual: true,
                });
            },
            active: mobile ? canvasPaneOpen && !workflowSide : (canvasView.mode === "canvas" && !artifactReaderOpen && !workflowSide),
            badge: mobile
                ? (canvasView.exists
                    && (canvasView.latestRev > (canvasView.lastViewedRev || 0)
                        || (canvasView.latestDataRev || 0) > (canvasView.lastViewedDataRev || 0))
                    && !canvasPaneOpen)
                : canvasView.unseen,
            // Three states: plain outline (empty), green dot bottom-left
            // (loaded), green + yellow (loaded with unseen changes).
            loadedDot: canvasView.exists,
        },
        // The Workflow tab (L1), between Canvas and Diagnostics, on every session (L2). It and the canvas switch each
        // other off; its dot is the canvas's (owner F4), and its name says so. Workflows are always on.
        {
            key: "workflow",
            icon: React.createElement(WorkflowGlyph, { decorative: true }),
            label: workflowTabOpen ? "Hide the Workflow tab" : workflowAttention ? "Workflow — needs attention" : "Workflow",
            onClick: () => {
                if (mobile) {
                    if (onToggleWorkflowPane) onToggleWorkflowPane();
                    return;
                }
                if (workflowTabOpen) {
                    controller.dispatch({ type: "ui/canvasOpen", open: false, sessionId: canvasView.sessionId });
                    return;
                }
                controller.dispatch({ type: "ui/sidePaneTab", tab: WORKFLOW_SIDE_TAB });
                if (canvasView.mode !== "canvas") controller.dispatch({ type: "ui/canvasOpen", open: true, sessionId: canvasView.sessionId });
            },
            active: workflowTabOpen,
            badge: workflowAttention,
        },
        // Providers & Budgets. Both device classes: what a turn costs, and
        // what stopped a session, are answers a person needs wherever they
        // are — and unlike the admin console the surface reflows to a phone.
        {
            key: "budget",
            icon: React.createElement(CoinGlyph),
            label: budgetOpen ? "Close budget" : "Budget — providers, limits and usage",
            onClick: () => {
                if (budgetOpen) controller.closeBudget();
                else controller.openBudget().catch(() => {});
            },
            active: budgetOpen,
        },
        // Diagnostics — Inspector + Activity as one column, desktop only.
        //
        // They used to be tabs inside the chat pane and were always present.
        // Off by default now, and behind this toggle: they are instrumentation,
        // not part of reading a conversation. The phone keeps them as nav tabs,
        // where there is no column to put them in.
        ...(mobile ? [] : [{
            key: "diagnostics",
            icon: React.createElement(DiagnosticsGlyph),
            label: diagnosticsOpen ? "Hide diagnostics" : "Show diagnostics (inspector and activity)",
            onClick: () => controller.dispatch({ type: "ui/diagnosticsOpen" }),
            active: diagnosticsOpen,
        }]),
        // Admin console is desktop-only: its settings tree, package detail
        // and file preview need width the phone layout cannot give them, so
        // the button is omitted rather than shipped half-working.
        ...(mobile ? [] : [{
            key: "admin",
            icon: React.createElement(CogGlyph),
            label: adminVisible ? `Close ${consoleName}` : (isAdminUser ? "Admin console" : "Settings"),
            onClick: () => controller.handleCommand(adminVisible ? UI_COMMANDS.CLOSE_ADMIN_CONSOLE : UI_COMMANDS.OPEN_ADMIN_CONSOLE).catch(() => {}),
            active: adminVisible,
        }]),
        // The Workspace MODE button. Budget and the Admin Console replace the
        // workspace; this is the way back, as a destination of its own rather
        // than "close whatever is open". Desktop only — the phone has no
        // admin console and its view cycle already sits in the header.
        ...(mobile ? [] : [{
            key: "workspace",
            icon: React.createElement(MainLayoutGlyph),
            label: "Sessions — session list, chat and panels",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_WORKSPACE).catch(() => {}),
            active: !moa?.active && !adminVisible && !budgetOpen,
        }]),
    ];

    if (moa) buttonDefs.push({
        key: "moa", icon: React.createElement(MoaGlyph),
        label: moa.returnTo ? "Back to MoA — Master of Agents" : "Master of Agents",
        active: moa.active, disabled: !moa.loaded,
        onClick: () => {
            controller.dispatch({ type: "ui/canvasMaximized", on: false });
            controller.handleCommand(UI_COMMANDS.OPEN_WORKSPACE).catch(() => {});
            moa.open();
        },
    });

    if (!mobile && moa?.desktop !== false && viewNavigation) for (const direction of ["back", "forward"]) buttonDefs.push({
        key: direction,
        icon: React.createElement("svg", { viewBox: "0 0 20 20", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
            React.createElement("path", { d: direction === "back" ? "M16 10H4m5-5-5 5 5 5" : "M4 10h12m-5-5 5 5-5 5" })),
        label: viewNavigation[`${direction}Label`],
        disabled: !viewNavigation[direction === "back" ? "canBack" : "canForward"],
        onClick: viewNavigation[direction],
    });

    const renderButton = (def) => {
        const button = React.createElement(IconButton, {
            key: def.key,
            icon: def.icon,
            label: def.label,
            onClick: def.onClick,
            disabled: Boolean(def.disabled),
            active: Boolean(def.active),
        });
        // Defs with corner markers wrap in the positioning span: yellow
        // top-right = unseen changes, green bottom-left = canvas has content.
        // They wrap without a marker too: a span that comes and goes makes a
        // new button, and a tap that began on the old one is lost.
        return "badge" in def
            ? React.createElement("span", { key: def.key, className: "ps-canvas-toggle" },
                button,
                def.loadedDot ? React.createElement("span", { className: "ps-canvas-loaded-dot", "aria-hidden": "true" }) : null,
                def.badge ? React.createElement("span", { className: "ps-canvas-badge", "aria-hidden": "true" }) : null)
            : button;
    };

    if (mobile) {
        // One row, two groups: actions left, the VIEW MODES right — they used
        // to be word tabs pinned to the bottom of the screen, and folding them
        // up here hands that whole strip back to the chat pane. Main is the
        // chat; the session list is the slide-over behind the leftmost button.
        // There is no Chat button: the chat is where every other surface
        // returns to. Diagnostics is a toggle: it opens the diagnostics view
        // (the inspector tabs, with Activity as one more tab) where it was
        // left, and a second tap returns to the chat. The list button and the
        // canvas toggle also lead back to the chat.
        const onDiagnostics = mobilePane === "inspector" || mobilePane === "activity";
        const diagnosticsPane = mobileDiagnosticsPane === "activity" ? "activity" : "inspector";
        const paneDefs = [
            {
                id: onDiagnostics ? "workspace" : diagnosticsPane,
                icon: DiagnosticsGlyph,
                active: onDiagnostics,
                label: onDiagnostics ? "Diagnostics — back to the chat" : "Diagnostics",
                focus: onDiagnostics ? "chat" : diagnosticsPane,
            },
        ];
        return React.createElement("div", { className: "ps-toolbar is-mobile" },
            React.createElement("div", { className: "ps-toolbar-row ps-toolbar-row-primary" },
                React.createElement("div", { className: "ps-toolbar-row-actions" }, buttonDefs.filter(def => def.key !== "moa").map(renderButton)),
                React.createElement("div", { className: "ps-toolbar-row-actions is-panes" },
                    ...buttonDefs.filter(def => def.key === "moa").map(renderButton),
                    paneDefs.map((def) => React.createElement(IconButton, {
                        key: "diagnostics",
                        icon: React.createElement(def.icon),
                        label: def.label,
                        active: def.active ?? (mobilePane === def.id && !mobileSessionsOpen),
                        onClick: () => {
                            if (onSelectMobilePane) onSelectMobilePane(def.id, def.focus);
                        },
                    })))),
        );
    }

    // Keep navigation in one permanent slot in every desktop mode. Context
    // controls occupy equal-width flanks; empty flanks still reserve space.
    const mode = moa?.active ? "moa" : adminVisible ? "admin" : (budgetOpen ? "budget" : "workspace");
    const ACTIONS = ["new", "filter"];
    const HISTORY = ["back", "forward"];
    // Workflow Simplified (L1): the Workflow button sits between Canvas and Diagnostics.
    const PANELS = ["canvas", "workflow", "diagnostics"];
    const MODES = ["workspace", "moa", "budget", "admin"];

    // While the canvas is full screen, ANY other button first drops full
    // screen and then does its own job. Pressing Filter and watching nothing
    // happen behind a canvas — or watching a panel open where you cannot see
    // it — is the confusing half of every full-screen mode. The Canvas and
    // Workflow toggles are exempt: each either switches the full-screen block
    // between the canvas and the Workflow tab (the mode stays, owner
    // 2026-11-06T06:28Z) or puts it away, and closing drops the flag in the
    // reducer.
    const withRestore = (def) => (HISTORY.includes(def.key) || (!canvasMaximized || def.key === "canvas" || def.key === "workflow") && !(moa?.active && ["workspace", "budget", "admin"].includes(def.key)) ? def : {
        ...def,
        onClick: (...args) => {
            controller.dispatch({ type: "ui/canvasMaximized", on: false });
            if (moa?.active && ["workspace", "budget", "admin"].includes(def.key)) moa.leave();
            return def.onClick?.(...args);
        },
    });
    const pick = (keys) => keys
        .map((key) => buttonDefs.find((d) => d.key === key))
        .filter(Boolean)
        .map(withRestore)
        .map(renderButton);
    const divider = (key) => React.createElement("span", { key, className: "ps-toolbar-divider", "aria-hidden": "true" });

    const rightCluster = [
        ...pick(MODES),
        divider("mode-divider"),
        ...pick(["theme"]),
    ];

    const toolbar = React.createElement("div", { ref: toolbarRef, className: `ps-toolbar${moa?.active ? " is-moa" : ""}` },
        React.createElement("div", { className: "ps-toolbar-side is-left" },
            moa?.active ? React.createElement("div", { id: "ps-moa-status-slot" }) : null,
            // Canvas controls retain their state in CanvasPane. Their portal
            // gets the flexible rail, so names/revisions cannot move history.
            canvasMaximized && !moa?.active
                ? React.createElement("span", { className: "ps-toolbar-canvas-slot", id: "ps-toolbar-canvas-slot" })
                : null),
        React.createElement("div", { className: "ps-toolbar-actions ps-toolbar-navigation", role: "navigation", "aria-label": moa?.active ? "Master of Agents" : "View navigation" },
            React.createElement("div", { className: "ps-toolbar-context is-before", id: "ps-toolbar-before-history" },
                mode === "workspace" ? pick(ACTIONS) : null),
            React.createElement("div", { className: "ps-toolbar-history" }, pick(HISTORY)),
            React.createElement("div", { className: "ps-toolbar-context is-after", id: "ps-toolbar-after-history" },
                mode === "workspace" ? pick(PANELS) : null)),
        React.createElement("div", { className: "ps-toolbar-side is-right" },
            React.createElement("span", { className: "ps-toolbar-meta-slot", id: "ps-toolbar-meta-slot" }),
            React.createElement("div", { className: "ps-toolbar-actions is-tools" }, rightCluster),
            React.createElement("span", { className: "ps-toolbar-signout-slot", id: "ps-toolbar-signout-slot" })),
    );

    // Rich desktop UI: the toolbar lives IN the portal header (one top bar)
    // rather than as its own strip, handing that row back to the panes. The
    // slot is rendered by PortalHeader in App.jsx, outside this tree, so the
    // handoff is a portal. Falls back to inline rendering when the slot is
    // absent (mobile layouts, embeddings that use their own header).
    if (headerSlot) return createPortal(toolbar, headerSlot);
    return toolbar;
}

/**
 * Pin a drag to the element that started it.
 *
 * Without capture, a resizer listens for pointerup on `window` — and never
 * hears it if the button is released over a CROSS-ORIGIN iframe. The artifact
 * reader is exactly that, and it sits directly beside the column resizer, so
 * releasing over a rendered artifact left the drag armed: the seam kept
 * following the pointer with no button held and the cursor stayed stuck in
 * col-resize.
 *
 * Pointer capture routes every subsequent event for this pointerId to the
 * capturing element regardless of what is underneath, iframes included. The
 * events still bubble to the window listeners the handles already use, so
 * this is additive.
 */
function capturePointerForDrag(event) {
    try {
        event.currentTarget?.setPointerCapture?.(event.pointerId);
    } catch {
        // Capture is best-effort; the body class below is the second line of
        // defence and the window listeners still work for same-origin drags.
    }
}

function ColumnResizeHandle({ controller, paneAdjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);

    React.useEffect(() => {
        if (!dragging) return undefined;

        const stopDragging = () => {
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-x");
        };

        // Apply at most one adjustment per frame. A drag emits pointermove far
        // faster than the browser paints, and each adjust re-renders every
        // pane — so most of that work was discarded before being displayed,
        // which is what made dragging a loaded layout feel heavy.
        let movePending = 0;
        let pendingClientX = 0;
        const applyMove = () => {
            movePending = 0;
            const dragState = dragStateRef.current;
            if (!dragState) return;
            const deltaCells = Math.round((pendingClientX - dragState.startX) / GRID_CELL_WIDTH);
            const deltaIncrement = deltaCells - dragState.appliedCells;
            if (!deltaIncrement) return;
            controller.adjustPaneSplit(deltaIncrement);
            dragState.appliedCells = deltaCells;
        };
        const onPointerMove = (event) => {
            if (!dragStateRef.current) return;
            pendingClientX = event.clientX;
            if (movePending) return;
            movePending = requestAnimationFrame(applyMove);
        };

        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", stopDragging);
        window.addEventListener("pointercancel", stopDragging);

        return () => {
            if (movePending) { cancelAnimationFrame(movePending); movePending = 0; }
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", stopDragging);
            window.removeEventListener("pointercancel", stopDragging);
            document.body.classList.remove("is-resizing-pane-x");
        };
    }, [controller, dragging]);

    return React.createElement("button", {
        type: "button",
        className: `ps-column-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize the inspector column. Double-click to reset.",
        "aria-label": "Resize inspector column",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            dragStateRef.current = {
                startX: event.clientX,
                appliedCells: 0,
            };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-x");
        },
        onDoubleClick: () => {
            if (!paneAdjust) return;
            controller.adjustPaneSplit(-paneAdjust);
        },
        onKeyDown: (event) => {
            if (event.key === "ArrowLeft") {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.GROW_RIGHT_PANE).catch(() => {});
                return;
            }
            if (event.key === "ArrowRight") {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.GROW_LEFT_PANE).catch(() => {});
            }
        },
    },
    React.createElement("span", { className: "ps-column-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}

function RowResizeHandle({ controller, sessionPaneAdjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);

    React.useEffect(() => {
        if (!dragging) return undefined;

        const stopDragging = () => {
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-y");
        };

        const onPointerMove = (event) => {
            const dragState = dragStateRef.current;
            if (!dragState) return;
            const deltaCells = Math.round((event.clientY - dragState.startY) / GRID_CELL_HEIGHT);
            const deltaIncrement = deltaCells - dragState.appliedCells;
            if (!deltaIncrement) return;
            controller.adjustSessionPaneSplit(deltaIncrement);
            dragState.appliedCells = deltaCells;
        };

        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", stopDragging);
        window.addEventListener("pointercancel", stopDragging);

        return () => {
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", stopDragging);
            window.removeEventListener("pointercancel", stopDragging);
            document.body.classList.remove("is-resizing-pane-y");
        };
    }, [controller, dragging]);

    return React.createElement("button", {
        type: "button",
        className: `ps-row-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize the sessions and chat panes. Double-click to reset.",
        "aria-label": "Resize sessions and chat panes",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            dragStateRef.current = {
                startY: event.clientY,
                appliedCells: 0,
            };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-y");
        },
        onDoubleClick: () => {
            if (!sessionPaneAdjust) return;
            controller.adjustSessionPaneSplit(-sessionPaneAdjust);
        },
        onKeyDown: (event) => {
            if (event.key === "ArrowUp") {
                event.preventDefault();
                controller.adjustSessionPaneSplit(-1);
                return;
            }
            if (event.key === "ArrowDown") {
                event.preventDefault();
                controller.adjustSessionPaneSplit(1);
            }
        },
    },
    React.createElement("span", { className: "ps-row-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-row-resizer-dot" }),
        React.createElement("span", { className: "ps-row-resizer-dot" }),
        React.createElement("span", { className: "ps-row-resizer-dot" })));
}

function SessionColumnResizeHandle({ controller, portalSessionColumnAdjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);

    React.useEffect(() => {
        if (!dragging) return undefined;

        const stopDragging = () => {
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-x");
        };

        const onPointerMove = (event) => {
            const dragState = dragStateRef.current;
            if (!dragState) return;
            const nextAdjust = clampNumber(
                dragState.startAdjust + (event.clientX - dragState.startX),
                dragState.minAdjust,
                dragState.maxAdjust,
            );
            controller.dispatch({
                type: "ui/portalSessionColumnAdjust",
                portalSessionColumnAdjust: nextAdjust,
            });
        };

        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", stopDragging);
        window.addEventListener("pointercancel", stopDragging);

        return () => {
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", stopDragging);
            window.removeEventListener("pointercancel", stopDragging);
            document.body.classList.remove("is-resizing-pane-x");
        };
    }, [controller, dragging]);

    return React.createElement("button", {
        type: "button",
        className: `ps-column-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize the sessions and chat columns. Double-click to reset.",
        "aria-label": "Resize sessions and chat columns",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            const gridNode = event.currentTarget.closest(".ps-workspace-main-grid");
            const bounds = portalSessionColumnBounds(gridNode?.getBoundingClientRect?.().width,
                gridNode?.closest?.(".ps-workspace-grid")?.getBoundingClientRect?.().width);
            dragStateRef.current = {
                startX: event.clientX,
                startAdjust: Number(portalSessionColumnAdjust) || 0,
                minAdjust: bounds.minAdjust,
                maxAdjust: bounds.maxAdjust,
            };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-x");
        },
        onDoubleClick: () => {
            controller.dispatch({ type: "ui/portalSessionColumnAdjust", portalSessionColumnAdjust: 0 });
        },
        onKeyDown: (event) => {
            const gridNode = event.currentTarget.closest(".ps-workspace-main-grid");
            const bounds = portalSessionColumnBounds(gridNode?.getBoundingClientRect?.().width,
                gridNode?.closest?.(".ps-workspace-grid")?.getBoundingClientRect?.().width);
            const adjustBy = (delta) => {
                const nextAdjust = clampNumber(
                    (Number(portalSessionColumnAdjust) || 0) + delta,
                    bounds.minAdjust,
                    bounds.maxAdjust,
                );
                controller.dispatch({
                    type: "ui/portalSessionColumnAdjust",
                    portalSessionColumnAdjust: nextAdjust,
                });
            };
            if (event.key === "ArrowLeft") {
                event.preventDefault();
                adjustBy(-24);
                return;
            }
            if (event.key === "ArrowRight") {
                event.preventDefault();
                adjustBy(24);
            }
        },
    },
    React.createElement("span", { className: "ps-column-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}


/**
 * The seam between the canvas and diagnostics columns.
 *
 * Only rendered when both are open — with one column the outer chat/right
 * handle is already the only split there is.
 *
 * Drag either column below PORTAL_COLUMN_SNAP_CLOSED_PX and releasing CLOSES
 * it: the user asked for "resized to 0 means toggled off, and it has to be
 * toggled back on". The adjust is reset at the same time, so re-opening from
 * the toolbar comes back at the even split rather than at the sliver that
 * closed it.
 *
 * Every drag and key press starts from the widths on screen (of-03, see
 * measureRightBlock). The keyboard never closes a column: it stops at the
 * narrowest width a drag would keep, so the focused seam stays on screen.
 */
function CanvasDiagnosticsResizeHandle({ controller, canvasPaneAdjust = 0, diagnosticsPaneAdjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);

    const widths = (ca, da) => ({
        canvas: PORTAL_CANVAS_COL_DEFAULT_PX + (Number(ca) || 0),
        diag: PORTAL_DIAG_COL_DEFAULT_PX + (Number(da) || 0),
    });

    // Moving the seam trades pixels between the two columns; the total — and
    // therefore chat — does not move. Below the snap on release, the starved
    // column CLOSES and both widths reset, so reopening is always usable.
    const commit = (ca, da) => {
        const w = widths(ca, da);
        if (w.canvas < PORTAL_COLUMN_SNAP_CLOSED_PX || w.diag < PORTAL_COLUMN_SNAP_CLOSED_PX) {
            controller.dispatch({ type: "ui/canvasPaneAdjust", canvasPaneAdjust: 0 });
            controller.dispatch({ type: "ui/diagnosticsPaneAdjust", diagnosticsPaneAdjust: 0 });
            controller.dispatch(w.canvas < PORTAL_COLUMN_SNAP_CLOSED_PX
                ? { type: "ui/canvasOpen", open: false, manual: true }
                : { type: "ui/diagnosticsOpen", open: false });
            return;
        }
        controller.dispatch({ type: "ui/canvasPaneAdjust", canvasPaneAdjust: ca });
        controller.dispatch({ type: "ui/diagnosticsPaneAdjust", diagnosticsPaneAdjust: da });
    };

    React.useEffect(() => {
        if (!dragging) return undefined;
        const onMove = (event) => {
            const st = dragStateRef.current;
            if (!st) return;
            const dx = event.clientX - st.startX;
            controller.dispatch({ type: "ui/canvasPaneAdjust", canvasPaneAdjust: st.startCanvas + dx });
            controller.dispatch({ type: "ui/diagnosticsPaneAdjust", diagnosticsPaneAdjust: st.startDiag - dx });
        };
        const onUp = () => {
            const st = dragStateRef.current;
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-x");
            if (st) {
                const ui = controller.getState()?.ui?.layout || {};
                commit(ui.canvasPaneAdjust ?? 0, ui.diagnosticsPaneAdjust ?? 0);
            }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
    }, [controller, dragging]);

    return React.createElement("button", {
        type: "button",
        className: `ps-column-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to trade width between the canvas and diagnostics. Drag one away to close it. Double-click to reset.",
        "aria-label": "Resize canvas and diagnostics columns",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            const shown = measureRightBlock(event.currentTarget);
            adoptShownRightWidths(controller, shown);
            dragStateRef.current = {
                startX: event.clientX,
                startCanvas: shown?.canvasAdjust ?? (Number(canvasPaneAdjust) || 0),
                startDiag: shown?.diagnosticsAdjust ?? (Number(diagnosticsPaneAdjust) || 0),
            };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-x");
        },
        onDoubleClick: () => {
            controller.dispatch({ type: "ui/canvasPaneAdjust", canvasPaneAdjust: 0 });
            controller.dispatch({ type: "ui/diagnosticsPaneAdjust", diagnosticsPaneAdjust: 0 });
        },
        onKeyDown: (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const shown = measureRightBlock(event.currentTarget);
            adoptShownRightWidths(controller, shown);
            const dx = event.key === "ArrowRight" ? PORTAL_COLUMN_KEY_STEP_PX : -PORTAL_COLUMN_KEY_STEP_PX;
            const ca = (shown?.canvasAdjust ?? (Number(canvasPaneAdjust) || 0)) + dx;
            const da = (shown?.diagnosticsAdjust ?? (Number(diagnosticsPaneAdjust) || 0)) - dx;
            const w = widths(ca, da);
            if (w.canvas < PORTAL_COLUMN_SNAP_CLOSED_PX || w.diag < PORTAL_COLUMN_SNAP_CLOSED_PX) return;
            commit(ca, da);
        },
    },
    React.createElement("span", { className: "ps-column-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}

/**
 * The zen seam: drags the chat rail, remembered per session. Double-click
 * puts the rail back at its default width (of-03).
 */
function ZenRailResizeHandle({ controller, sessionId, railPx = PORTAL_ZEN_RAIL_DEFAULT_PX }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);
    React.useEffect(() => {
        if (!dragging) return undefined;
        const onMove = (event) => {
            const st = dragStateRef.current;
            if (!st) return;
            controller.dispatch({ type: "canvas/zenRail", sessionId, px: st.start + (event.clientX - st.startX) });
        };
        const onUp = () => {
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-x");
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
    }, [controller, dragging, sessionId]);
    return React.createElement("button", {
        type: "button",
        className: `ps-column-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize session against the canvas (remembered for this session). Double-click to reset.",
        "aria-label": "Resize the zen chat rail",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            dragStateRef.current = { startX: event.clientX, start: railPx };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-x");
        },
        onDoubleClick: () => controller.dispatch({ type: "canvas/zenRail", sessionId, px: PORTAL_ZEN_RAIL_DEFAULT_PX }),
        onKeyDown: (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            controller.dispatch({ type: "canvas/zenRail", sessionId,
                px: railPx + (event.key === "ArrowRight" ? PORTAL_COLUMN_KEY_STEP_PX : -PORTAL_COLUMN_KEY_STEP_PX) });
        },
    },
    React.createElement("span", { className: "ps-column-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}

/**
 * The seam between chat and the right block. Chat flexes, so this drags the
 * width of the column beside it — canvas when open, else diagnostics. The
 * other column never moves: growing chat shrinks only its neighbour.
 *
 * Every drag and key press starts from the widths on screen and stores them
 * for both columns first (of-03, see measureRightBlock), so the seam moves
 * at once and moves itself, never the seam between canvas and diagnostics.
 * It grows the block until session reaches its floor; a drag that leaves the
 * column narrower than the snap width closes it on release; the keyboard
 * stops at the snap width instead, so the focused seam stays on screen.
 * Double-click resets.
 */
function ChatRightResizeHandle({ controller, target, adjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);
    const actionType = target === "canvas" ? "ui/canvasPaneAdjust" : "ui/diagnosticsPaneAdjust";
    const key = target === "canvas" ? "canvasPaneAdjust" : "diagnosticsPaneAdjust";
    const base = target === "canvas" ? PORTAL_CANVAS_COL_DEFAULT_PX : PORTAL_DIAG_COL_DEFAULT_PX;

    // Where the seam is and how far the block may still grow, from the screen.
    const startFrom = (element) => {
        const shown = measureRightBlock(element);
        adoptShownRightWidths(controller, shown);
        const startAdjust = (target === "canvas" ? shown?.canvasAdjust : shown?.diagnosticsAdjust) ?? (Number(adjust) || 0);
        return { startAdjust, maxAdjust: startAdjust + (shown ? shown.chatSpare : Number.POSITIVE_INFINITY) };
    };

    const commit = (next) => {
        if (base + next < PORTAL_COLUMN_SNAP_CLOSED_PX) {
            controller.dispatch({ type: actionType, [key]: 0 });
            controller.dispatch(target === "canvas"
                ? { type: "ui/canvasOpen", open: false, manual: true }
                : { type: "ui/diagnosticsOpen", open: false });
            return;
        }
        controller.dispatch({ type: actionType, [key]: next });
    };

    React.useEffect(() => {
        if (!dragging) return undefined;
        const onMove = (event) => {
            const st = dragStateRef.current;
            if (!st) return;
            // Pointer right = chat grows = the neighbour gives up the pixels.
            // Pointer left stops where chat reaches its floor: past that the
            // grid cannot give the right block more pixels, and an adjust
            // that keeps climbing anyway only inflates the stored width so
            // the next drag has to unwind it before anything moves.
            const next = st.startAdjust - (event.clientX - st.startX);
            controller.dispatch({ type: actionType, [key]: Math.min(next, st.maxAdjust) });
        };
        const onUp = () => {
            const st = dragStateRef.current;
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-x");
            if (st) commit((controller.getState()?.ui?.layout || {})[key] ?? 0);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
    }, [controller, dragging, actionType, key]);

    return React.createElement("button", {
        type: "button",
        className: `ps-column-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize. Drag the column away to close it. Double-click to reset.",
        "aria-label": "Resize the right column",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            // How far the right block may still grow: exactly what chat can
            // give before it reaches its floor. Measured at drag start from
            // the chat slot (the main grid's last column), the same element
            // the grid template protects with its own minimum. The session
            // list never gives way to the right block; see the grid template.
            const { startAdjust, maxAdjust } = startFrom(event.currentTarget);
            dragStateRef.current = { startX: event.clientX, startAdjust, maxAdjust };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-x");
        },
        onDoubleClick: () => controller.dispatch({ type: actionType, [key]: 0 }),
        onKeyDown: (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const { startAdjust, maxAdjust } = startFrom(event.currentTarget);
            const next = event.key === "ArrowLeft"
                ? Math.min(startAdjust + PORTAL_COLUMN_KEY_STEP_PX, Math.max(startAdjust, maxAdjust))
                : Math.max(startAdjust - PORTAL_COLUMN_KEY_STEP_PX, PORTAL_COLUMN_SNAP_CLOSED_PX - base);
            if (next !== startAdjust) controller.dispatch({ type: actionType, [key]: next });
        },
    },
    React.createElement("span", { className: "ps-column-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}

/**
 * The inspector/activity seam, in continuous pixels — it follows the pointer
 * 1:1. Replaces the row-quantized ActivityRowResizeHandle for the portal:
 * that one converted drags to whole terminal rows (~20px notches) against
 * geometry computed from the whole viewport rather than this column, and the
 * legacy layout could snap-collapse a pane mid-drag. The grid's minmax does
 * all the clamping now.
 */
function DiagnosticsSplitResizeHandle({ controller, splitAdjust = 0 }) {
    const dragStateRef = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);
    React.useEffect(() => {
        if (!dragging) return undefined;
        const onMove = (event) => {
            const st = dragStateRef.current;
            if (!st) return;
            // The first grid track is `50% + adjust`, while the divider takes
            // real space between the two panes. Its bounds are asymmetric:
            // -column/2 makes Inspector 0px; column/2-divider makes Activity
            // 0px. Using one symmetric half-range left an 8-9px pane remnant.
            const next = clampNumber(st.start + (event.clientY - st.startY), st.minAdjust, st.maxAdjust);
            controller.dispatch({ type: "ui/diagnosticsSplitAdjust", diagnosticsSplitAdjust: next });
        };
        const onUp = () => {
            dragStateRef.current = null;
            setDragging(false);
            document.body.classList.remove("is-resizing-pane-y");
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            document.body.classList.remove("is-resizing-pane-y");
        };
    }, [controller, dragging]);
    return React.createElement("button", {
        type: "button",
        className: `ps-row-resizer${dragging ? " is-dragging" : ""}`,
        title: "Drag to resize the inspector and activity panes. Double-click to reset.",
        "aria-label": "Resize the inspector and activity panes",
        onPointerDown: (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            capturePointerForDrag(event);
            const col = event.currentTarget.closest(".ps-workspace-column");
            const columnHeight = Math.max(0, col?.getBoundingClientRect?.().height || 0);
            const dividerHeight = Math.max(0, event.currentTarget.getBoundingClientRect().height || 0);
            const { minAdjust, maxAdjust } = getDiagnosticsSplitAdjustBounds(columnHeight, dividerHeight);
            dragStateRef.current = {
                startY: event.clientY,
                start: clampNumber(Number(splitAdjust) || 0, minAdjust, maxAdjust),
                minAdjust,
                maxAdjust,
            };
            setDragging(true);
            document.body.classList.add("is-resizing-pane-y");
        },
        onDoubleClick: () => controller.dispatch({ type: "ui/diagnosticsSplitAdjust", diagnosticsSplitAdjust: 0 }),
        onKeyDown: (event) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const col = event.currentTarget.closest(".ps-workspace-column");
            const columnHeight = Math.max(0, col?.getBoundingClientRect?.().height || 0);
            const dividerHeight = Math.max(0, event.currentTarget.getBoundingClientRect().height || 0);
            const { minAdjust, maxAdjust } = getDiagnosticsSplitAdjustBounds(columnHeight, dividerHeight);
            // One key moves the seam a fixed step, as on every other seam (F-07). It used to move by the divider's own
            // height, which was the 18px gutter and is now the 1px hairline (--ps-resizer-track).
            const start = clampNumber(Number(splitAdjust) || 0, minAdjust, maxAdjust);
            controller.dispatch({
                type: "ui/diagnosticsSplitAdjust",
                diagnosticsSplitAdjust: clampNumber(
                    start + (event.key === "ArrowDown" ? PORTAL_COLUMN_KEY_STEP_PX : -PORTAL_COLUMN_KEY_STEP_PX),
                    minAdjust,
                    maxAdjust,
                ),
            });
        },
    },
    React.createElement("span", { className: "ps-row-resizer-handle", "aria-hidden": "true" },
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" }),
        React.createElement("span", { className: "ps-column-resizer-dot" })));
}



/**
 * Add a provider. The name is permanent — sessions refer to it — and the
 * credential is the key itself, never a pointer to one.
 */
function CreateProviderSheet({
    types, existingNames, isAdmin, busy, error, onDirty, onCancel, onConfirm,
    initialName = "", initialShared = false, initialType = "", updateProvider = null, mobile = false,
}) {
    const updating = Boolean(updateProvider);
    const [name, setName] = React.useState(initialName);
    const [type, setType] = React.useState(initialType || types[0]?.id || "");
    const [credential, setCredential] = React.useState("");
    const [baseUrl, setBaseUrl] = React.useState("");
    const [shared, setShared] = React.useState(isAdmin && initialShared);
    const ref = React.useRef(null);
    React.useEffect(() => { ref.current?.focus(); }, []);
    React.useEffect(() => { if (!type && types[0]) setType(types[0].id); }, [types, type]);

    const trimmed = name.trim();
    // A name is unique across the cluster and immutable, so a clash is
    // permanent. The database refuses it too; refusing here saves the trip.
    const taken = !updating && existingNames.some((existing) => existing.toLowerCase() === trimmed.toLowerCase());
    // MAJOR 16: the database's own check constraint allows only these, and it
    // reports every violation with one fixed sentence — so a name refused for
    // its LENGTH was told to use letters and numbers, which it already did.
    // Bounded and named here instead, where the rule can be said precisely.
    const badChars = trimmed !== "" && !/^[A-Za-z0-9._-]+$/.test(trimmed);
    const tooLong = trimmed.length > 64;
    // A workload-identity type carries no key: the worker authenticates as
    // itself. So the form asks for nothing to paste, and requiring a
    // credential would make the type impossible to add from this screen.
    const workloadIdentity = types.find((option) => option.id === type)?.usesWorkloadIdentity === true;
    // It runs on the worker's identity, which is the organization's, so it can
    // only be shared — a personal one would spend the cluster's account under
    // a name no administrator can cap. The server refuses it too.
    const sharedOnly = workloadIdentity;
    const effectiveShared = sharedOnly ? true : shared;
    const valid = Boolean(trimmed) && !taken && !badChars && !tooLong
        && Boolean(type) && (workloadIdentity || Boolean(credential.trim()))
        && (!sharedOnly || isAdmin);
    const isGithub = /github/i.test(type);
    const submit = () => {
        if (!valid) return;
        const input = {
            name: trimmed, type, shared: effectiveShared,
            credentials: workloadIdentity
                ? { kind: "workloadIdentity" }
                : isGithub ? { githubToken: credential.trim() } : { apiKey: credential.trim() },
            baseUrl: baseUrl.trim() || null,
        };
        setCredential("");
        onConfirm(input);
    };
    const cancel = () => {
        setCredential("");
        onCancel();
    };

    return React.createElement(BudgetSheet, {
        title: updating ? `Update key for ${trimmed}` : (isGithub ? "Add GitHub Copilot provider" : "Add model provider"),
        fullScreen: mobile,
        subtitle: effectiveShared ? "Shared" : "Personal",
        confirmLabel: updating ? "Update key" : "Add provider", busy, disabled: !valid, error, onCancel: cancel, onConfirm: submit,
        // The whole point of an update is what does NOT change. Saying so is
        // the difference between "replace the key" and "did I just make a
        // second provider?" — the Delete sheet below spells out its
        // consequences the same way.
        footNote: updating
            ? "Only the key changes. The name, type, base URL, defaults, system-session routing and usage history all stay as they are."
            : "",
    },
    React.createElement(SheetField, {
        label: "Name",
        hint: taken ? "A provider with that name already exists, and names are unique across the cluster."
            : tooLong ? `Too long: ${trimmed.length} characters, and a name may be at most 64.`
                : badChars ? "Letters, numbers, dot, dash and underscore only — no colon, no spaces, no accents: a session refers to it as \"<provider>:<model>\"."
                    : updating ? "Not changing. Sessions keep referring to it as provider:model."
                        : "Permanent. Used in provider:model.",
    },
    React.createElement("input", {
        ref, className: `ps-budget-input${updating ? " is-static" : ""}${(taken || badChars || tooLong) && trimmed ? " is-invalid" : ""}`,
        "aria-label": "Provider name",
        value: name, placeholder: "azure-prod",
        disabled: updating,
        onChange: (event) => { onDirty?.(); setName(event.target.value); },
        onKeyDown: (event) => { if (event.key === "Enter" && valid) submit(); },
    })),
    React.createElement(SheetField, {
        label: "Type",
        hint: updating ? "Not changing." : "Backend and model catalog.",
    },
    React.createElement("select", {
        className: `ps-budget-input${updating ? " is-static" : ""}`, "aria-label": "Provider type",
        value: type, disabled: updating, onChange: (event) => { onDirty?.(); setType(event.target.value); },
    }, types.length === 0
        ? React.createElement("option", { value: "" }, "No provider types are listed on this deployment")
        : types.map((option) => React.createElement("option", { key: option.id, value: option.id }, option.id)))),
    workloadIdentity
        ? React.createElement(SheetField, {
            label: "Authentication",
            hint: "Nothing is stored. The worker mints a short-lived token for each request.",
        },
        React.createElement("div", { className: "ps-budget-input is-static", role: "note" },
            "Use the Workload Identity configured in the worker"))
        : React.createElement(SheetField, {
            label: updating
                ? (isGithub ? "New GitHub Copilot token" : "New API key")
                : (isGithub ? "GitHub Copilot token" : "API key"),
            hint: updating
                ? "Replaces the current one. The existing key is never shown."
                : "Paste the token value.",
        },
        React.createElement("input", {
            className: "ps-budget-input", type: "password", autoComplete: "off",
            "aria-label": updating
                ? (isGithub ? "New GitHub Copilot token" : "New API key")
                : (isGithub ? "GitHub Copilot token" : "API key"),
            value: credential, placeholder: "Paste token",
            onChange: (event) => { onDirty?.(); setCredential(event.target.value); },
            // While updating this is the only editable field, and the Name input
            // that carries the other Enter handler is disabled — so without this
            // the sheet cannot be submitted from the keyboard at all.
            onKeyDown: (event) => { if (event.key === "Enter" && valid) submit(); },
        })),
    !updating ? React.createElement(SheetField, { label: "Base URL", hint: "Optional." },
        React.createElement("input", {
            className: "ps-budget-input", value: baseUrl, placeholder: "https://…",
            "aria-label": "Base URL",
            onChange: (event) => setBaseUrl(event.target.value),
        })) : null,
    sharedOnly && !updating ? React.createElement(SheetField, {
        label: "Access",
        hint: "It runs on the worker's own identity, which belongs to the organization, so it cannot be personal.",
    },
    React.createElement("div", { className: "ps-budget-input is-static", role: "note" }, "Shared"))
    : isAdmin && !updating ? React.createElement(SheetField, { label: "Access" },
        React.createElement(Segmented, {
            value: shared ? "shared" : "mine", onChange: (value) => setShared(value === "shared"),
            label: "Access",
            options: [{ value: "shared", label: "Shared" }, { value: "mine", label: "Only me" }],
        })) : null);
}

const SESSION_DIALOG_TABS = [["agent", "Agent"], ["sandbox", "Sandbox"]];

/** The tabs of the create-session dialog. The arrow keys move along them, and the panel follows. */
function SessionDialogTabs({ controller, tab }) {
    const refs = React.useRef({});
    const move = (event) => {
        const other = tab === "agent" ? "sandbox" : "agent";
        const next = { ArrowLeft: other, ArrowRight: other, Home: "agent", End: "sandbox" }[event.key];
        if (!next) return;
        event.preventDefault();
        controller.showSessionDialogTab(next);
        refs.current[next]?.focus();
    };
    return React.createElement("div", { className: "ps-session-tabs", role: "tablist", "aria-label": "New session", onKeyDown: move },
        SESSION_DIALOG_TABS.map(([id, label]) => React.createElement("button", {
            key: id, ref: (node) => { refs.current[id] = node; }, type: "button", role: "tab", id: `ps-session-tab-${id}`, className: `ps-session-tab${tab === id ? " is-active" : ""}`,
            "aria-selected": tab === id, "aria-controls": "ps-session-tabpanel", tabIndex: tab === id ? 0 : -1,
            onClick: () => controller.showSessionDialogTab(id),
        }, label)));
}

/** Which sandbox the session gets. A click opens the tab. */
function SandboxLine({ controller, line }) {
    return React.createElement("button", { type: "button", className: `ps-sandbox-line${line.warn ? " is-warn" : ""}`, onClick: () => controller.showSessionDialogTab("sandbox") },
        React.createElement("small", null, "Sandbox"),
        React.createElement("strong", null, line.name),
        line.mark ? React.createElement("span", { className: `ps-sandbox-badge ${line.mark === "your choice" ? "is-accent" : "is-ok"}` }, line.mark) : null,
        React.createElement("span", { className: "ps-sandbox-line__action" }, `${line.action} ›`));
}

/** With tabs or Back, Tab stays in the dialog and Enter presses the focused button. On a row and in the search box, Enter goes on. */
function sessionDialogKey(event) {
    if (event.key !== "Tab" && event.target.closest(".ps-modal-list, [role='radiogroup'], [role='tablist'], input")) return;
    dialogKey(event, event.currentTarget);
}

export function ModalLayer({ controller }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const touchScale = useControllerSelector(controller, (state) => Boolean(state.ui.touchScale));
    // The confirm box's title and message ids, for its dialog name and description (ModalDialog).
    const confirmDialogId = React.useId();
    const theme = getTheme(themeId);
    const modalState = useControllerSelector(controller, (state) => ({
        rawModal: state.ui.modal,
        themePicker: selectThemePickerModal(state),
        modelPicker: selectModelPickerModal(state),
        reasoningEffortPicker: selectReasoningEffortPickerModal(state),
        contextTierPicker: selectContextTierPickerModal(state),
        sandboxTab: selectSandboxTab(state),
        sessionAgentPicker: selectSessionAgentPickerModal(state),
        sessionGroupPicker: selectSessionGroupPickerModal(state),
        sessionGroupName: selectSessionGroupNameModal(state),
        sessionWorkspace: selectSessionWorkspaceModal(state),
        artifactPicker: selectArtifactPickerModal(state),
        logFilter: selectLogFilterModal(state),
        filesFilter: selectFilesFilterModal(state),
        historyFormat: selectHistoryFormatModal(state),
        renameSession: selectRenameSessionModal(state),
        sessionOwnerFilter: selectSessionOwnerFilterModal(state),
        artifactUpload: selectArtifactUploadModal(state),
        confirm: selectConfirmModal(state),
        logsFilter: state.logs.filter,
        filesFilterState: state.files.filter,
        historyFormatState: state.executionHistory?.format || "pretty",
    }), shallowEqualObject);
    const modal = modalState.rawModal;
    const renameInputRef = React.useRef(null);
    const groupNameInputRef = React.useRef(null);
    const workspaceInputRef = React.useRef(null);
    const listModalRef = React.useRef(null);
    // Full-text search for the people list in the session filter.
    const [ownerFilterQuery, setOwnerFilterQuery] = React.useState("");
    const ownerFilterOpen = modal?.type === "sessionOwnerFilter";
    React.useEffect(() => { if (!ownerFilterOpen) setOwnerFilterQuery(""); }, [ownerFilterOpen]);

    React.useEffect(() => {
        if (modal?.type !== "renameSession" || !modalState.renameSession) return;
        const inputNode = renameInputRef.current;
        if (!inputNode) return;
        if (document.activeElement !== inputNode) {
            try {
                inputNode.focus({ preventScroll: true });
            } catch {
                inputNode.focus();
            }
        }
        inputNode.setSelectionRange(modalState.renameSession.cursorIndex, modalState.renameSession.cursorIndex);
    }, [modal?.type, modalState.renameSession?.cursorIndex, modalState.renameSession?.value]);

    React.useEffect(() => {
        if (modal?.type !== "sessionGroupName" || !modalState.sessionGroupName) return;
        const inputNode = groupNameInputRef.current;
        if (!inputNode) return;
        if (document.activeElement !== inputNode) {
            try {
                inputNode.focus({ preventScroll: true });
            } catch {
                inputNode.focus();
            }
        }
        inputNode.setSelectionRange(modalState.sessionGroupName.cursorIndex, modalState.sessionGroupName.cursorIndex);
    }, [modal?.type, modalState.sessionGroupName?.cursorIndex, modalState.sessionGroupName?.value]);

    React.useEffect(() => {
        if (modal?.type !== "sessionWorkspace" || !modalState.sessionWorkspace) return;
        const inputNode = workspaceInputRef.current;
        if (!inputNode) return;
        if (document.activeElement !== inputNode) {
            try {
                inputNode.focus({ preventScroll: true });
            } catch {
                inputNode.focus();
            }
        }
        inputNode.setSelectionRange(modalState.sessionWorkspace.cursorIndex, modalState.sessionWorkspace.cursorIndex);
    }, [modal?.type, modalState.sessionWorkspace?.cursorIndex, modalState.sessionWorkspace?.value]);

    React.useEffect(() => {
        if (!modal) return;
        if (![
            "themePicker",
            "modelPicker",
            "reasoningEffortPicker",
            "contextTierPicker",
            "sessionAgentPicker",
            "sessionGroupPicker",
            "artifactPicker",
            "sessionOwnerFilter",
            "logFilter",
            "filesFilter",
            "historyFormat",
        ].includes(modal.type)) {
            return;
        }

        const listNode = listModalRef.current;
        if (!listNode) return;
        const selected = listNode.querySelector(".ps-list-button.is-selected");
        if (selected && typeof selected.scrollIntoView === "function") {
            selected.scrollIntoView({ block: "nearest" });
        }
    }, [
        modal?.type,
        modal?.selectedIndex,
        modalState.themePicker?.selectedRowIndex,
        modalState.modelPicker?.selectedRowIndex,
        modalState.reasoningEffortPicker?.selectedRowIndex,
        modalState.contextTierPicker?.selectedRowIndex,
        modalState.sessionAgentPicker?.selectedRowIndex,
        modalState.sessionGroupPicker?.selectedRowIndex,
        modalState.artifactPicker?.selectedRowIndex,
        modalState.sessionOwnerFilter?.selectedRowIndex,
        modalState.logFilter?.selectedRowIndex,
        modalState.filesFilter?.selectedRowIndex,
        modalState.historyFormat?.selectedRowIndex,
    ]);

    // After the first step, the selected row has the focus: Enter goes on, and Tab reaches Back.
    const stepWithFocus = (modal?.back || modal?.kept) && modal.type !== "sessionAgentPicker" ? modal.type : null;
    React.useEffect(() => {
        if (stepWithFocus) listModalRef.current?.querySelector(".is-selected")?.focus({ preventScroll: true });
    }, [stepWithFocus]);

    if (!modal) return null;

    const close = () => controller.handleCommand(UI_COMMANDS.CLOSE_MODAL).catch(() => {});

    // Display preferences that belong beside the theme rather than in a
    // settings screen of their own. Rendered in the theme picker's footer: it
    // is the "how this looks" surface, and a checkbox there is discoverable in
    // a way a keyboard-only command never is.
    const renderTouchScaleToggle = () => React.createElement("label", {
        className: "ps-modal-toggle",
        title: "Larger type and bigger hit targets, for phones and touch screens.",
    },
        React.createElement("input", {
            type: "checkbox",
            checked: touchScale,
            onChange: (event) => controller.dispatch({ type: "ui/touchScale", enabled: event.target.checked }),
        }),
        React.createElement("span", null, "Mobile"));

    // The Identity section of the new-session picker, below the agent details and above Create: one native radio
    // row per identity the server lists (its label, and its description as the helper line when it has one), or the
    // one message for loading, failure (with Retry) or an empty list. A single identity is a read-only row.
    const renderIdentitySection = (identity) => {
        if (!identity) return null;
        const rowText = (row) => React.createElement("span", { className: "ps-identity-text" },
            React.createElement("span", { className: "ps-identity-label" }, row.label),
            row.description ? React.createElement("span", { className: "ps-identity-helper" }, row.description) : null,
            !row.enabled && row.reason ? React.createElement("span", { className: "ps-identity-reason" }, row.reason) : null,
            !row.enabled && row.fix ? React.createElement("span", { className: "ps-identity-fix" }, row.fix) : null);
        let body;
        if (identity.message) {
            body = React.createElement("div", { className: `ps-identity-message${identity.status === "error" ? " is-error" : ""}`,
                role: identity.status === "error" ? "alert" : "status", title: identity.error || undefined },
                React.createElement("span", null, identity.message),
                identity.canRetry ? React.createElement("button", {
                    type: "button",
                    className: "ps-modal-button ps-identity-retry",
                    onClick: () => controller.retrySessionIdentities().catch(() => {}),
                }, "Retry") : null);
        } else if (identity.readOnly) {
            body = React.createElement("div", { className: `ps-identity-row ps-identity-readonly${identity.options[0].enabled ? "" : " is-disabled"}` },
                rowText(identity.options[0]));
        } else {
            body = React.createElement("div", { className: "ps-identity-rows", role: "radiogroup", "aria-label": identity.label },
                identity.options.map((row) => React.createElement("label", {
                    key: row.id,
                    className: `ps-identity-row${row.enabled ? "" : " is-disabled"}${row.id === identity.selectedId ? " is-selected" : ""}`,
                },
                    React.createElement("input", {
                        type: "radio",
                        name: "ps-new-session-identity",
                        value: row.id,
                        checked: row.id === identity.selectedId,
                        disabled: !row.enabled,
                        onChange: () => controller.setSessionIdentity(row.id),
                        // A focused radio is an input, so the page's Enter shortcut skips it: Enter submits from here.
                        onKeyDown: (event) => {
                            if (event.key !== "Enter") return;
                            event.preventDefault();
                            event.stopPropagation();
                            controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                        },
                    }),
                    rowText(row))));
        }
        return React.createElement("section", { className: "ps-identity-section", "aria-label": identity.label, title: identity.tooltip },
            React.createElement("div", { className: "ps-identity-title" }, identity.label),
            body,
            identity.conflict ? React.createElement("div", { className: "ps-identity-message is-error ps-identity-conflict", role: "alert" }, identity.conflict) : null);
    };

    // `tabs`: only for the create-session dialog of a person who has a choice of sandbox.
    const renderListModal = (presentation, confirmLabel = "Apply", footerExtras = null, headerExtras = null, tabs = null, { bodyExtras = null, confirmDisabled = false } = {}) => {
        const rows = Array.isArray(presentation.rows) ? presentation.rows : [];
        const rowItemIndexes = Array.isArray(presentation.rowItemIndexes) ? presentation.rowItemIndexes : null;
        const usesHangingIndent = modal.type === "modelPicker" || modal.type === "reasoningEffortPicker" || modal.type === "contextTierPicker" || modal.type === "sessionAgentPicker";
        const renderedList = rowItemIndexes && rowItemIndexes.length === rows.length
            ? rows.map((row, rowIndex) => {
                const itemIndex = rowItemIndexes[rowIndex];
                const runs = Array.isArray(row)
                    ? row
                    : normalizeLines([row])[0]?.runs || [{ text: row?.text || "", color: row?.color }];
                if (itemIndex == null || itemIndex < 0) {
                    return React.createElement("div", {
                        key: `row:${rowIndex}`,
                        className: "ps-line ps-modal-list-heading-line",
                    }, React.createElement(Runs, { runs, theme }));
                }
                const item = modal.items?.[itemIndex];
                return React.createElement("button", {
                    key: item?.id || `row:${rowIndex}`,
                    type: "button",
                    className: `ps-list-button ps-modal-list-button${itemIndex === modal.selectedIndex ? " is-selected" : ""}${usesHangingIndent ? " is-hanging" : ""}${item?.disabled ? " is-disabled" : ""}`,
                    onClick: () => {
                        controller.dispatch({ type: "ui/modalSelection", index: itemIndex });
                    },
                },
                React.createElement("div", { className: "ps-line ps-modal-list-line" },
                    React.createElement(Runs, { runs, theme })));
            })
            : (modal.items || []).flatMap((item, index, allItems) => {
                const button = React.createElement("button", {
                    key: item.id || index,
                    type: "button",
                    className: `ps-list-button ps-modal-list-button${index === modal.selectedIndex ? " is-selected" : ""}${usesHangingIndent ? " is-hanging" : ""}${item?.disabled ? " is-disabled" : ""}`,
                    onClick: () => controller.dispatch({ type: "ui/modalSelection", index }),
                },
                React.createElement("div", { className: "ps-line ps-modal-list-line" },
                    React.createElement(Runs, {
                        runs: Array.isArray(rows?.[index])
                            ? rows[index]
                            : normalizeLines([rows?.[index]])[0]?.runs || [{ text: rows?.[index]?.text || "", color: rows?.[index]?.color }],
                        theme,
                    })));
                // A group heading is emitted BETWEEN buttons, never as one of
                // them: `index` still addresses items 1:1, so selectedIndex,
                // arrow-key navigation and the scroll-into-view math are all
                // untouched by grouping. Only lists whose items carry a
                // `group` (today: the theme picker) get headings at all.
                const startsGroup = item?.group && item.group !== allItems[index - 1]?.group;
                if (!startsGroup) return [button];
                return [
                    React.createElement("div", {
                        key: `group:${item.group}`,
                        className: "ps-modal-list-group",
                        "aria-hidden": "true",
                    }, item.group),
                    button,
                ];
            });

        const lists = React.createElement(React.Fragment, null,
            headerExtras,
            React.createElement("div", { className: "ps-modal-grid" },
                React.createElement("div", { ref: listModalRef, className: "ps-modal-list" },
                    renderedList,
                ),
                React.createElement("div", { className: "ps-modal-details" },
                    React.createElement("div", { className: "ps-modal-details-title" }, presentation.detailsTitle || "Details"),
                    normalizeLines(presentation.detailsLines || []).map((line, index) => React.createElement(Line, { key: `detail:${index}`, line, theme, className: "ps-modal-detail-line" })),
                ),
            ),
            bodyExtras,
        );
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
        React.createElement("div", {
            className: `ps-modal is-list${modal.type === "themePicker" ? " is-theme-picker" : ""}`, onClick: (event) => event.stopPropagation(),
            ...(tabs || modal.back || modal.kept ? { onKeyDown: sessionDialogKey } : {}),
        },
            React.createElement("div", { className: "ps-modal-header" },
                React.createElement("div", { className: "ps-modal-title" }, tabs ? "New session" : presentation.title),
                React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
            ),
            tabs ? React.createElement(React.Fragment, null,
                tabs.top,
                React.createElement("div", { className: "ps-session-tabpanel", role: "tabpanel", id: "ps-session-tabpanel", "aria-label": tabs.panel ? "Sandbox" : "Agent" },
                    tabs.panel ?? React.createElement(React.Fragment, null, tabs.line, lists))) : lists,
            React.createElement("div", { className: `ps-modal-footer${modal.back || hasNextStep(modal) ? " has-steps" : ""}` },
                modal.back ? React.createElement("button", { type: "button", className: "ps-modal-button is-back", onClick: () => controller.backInSessionDialog() }, "Back") : null,
                footerExtras,
                React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Cancel"),
                React.createElement("button", {
                    type: "button",
                    className: "ps-modal-button is-primary",
                    ...(confirmDisabled || tabs?.isBlocked ? { disabled: true } : {}),
                    onClick: () => controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {}),
                }, confirmLabel)),
        ));
    };

    if (modal.type === "confirm" && modalState.confirm) {
        const isAlert = Boolean(modal.alert);
        const isDestructive = !isAlert && (modal.action === "deleteSession" || modal.action === "removeSystemSession"
            || (modal.action === "workflowRunCommand" && modal.workflowRunCommand?.operation === "cancel"));
        // The regenerate confirm carries distillation inputs: a mode select and
        // an optional distilling-instructions textarea, bound to modal.extras.
        const isRegen = modal.action === "regenerateSession";
        const extras = modal.extras || {};
        const titleId = `${confirmDialogId}-title`, messageId = `${confirmDialogId}-message`;
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: modalState.confirm.closesOnBackdrop === false ? undefined : close },
            // Keyed by the sign-in request: when the next request replaces this one, a press begun here does not end on its buttons.
            React.createElement(ModalDialog, { key: modalState.confirm.requestId ?? "confirm", className: "ps-modal is-narrow", titleId, messageId },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title", id: titleId }, modalState.confirm.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                // One body (review D7): the message and Regenerate's options scroll together, never as two regions.
                React.createElement("div", { className: "ps-modal-body ps-modal-stack" },
                    React.createElement("p", { id: messageId, style: { color: "#94a3b8", margin: 0 } }, modalState.confirm.message),
                modalState.confirm.queueText
                    ? React.createElement("p", { className: "ps-identity-queue", role: "status", style: { margin: 0, fontWeight: 600 } }, modalState.confirm.queueText)
                    : null,
                modalState.confirm.errorText
                    ? React.createElement("p", { className: "ps-identity-error", role: "alert", style: { margin: 0, fontWeight: 600, color: "#f87171" } }, modalState.confirm.errorText)
                    : null,
                modalState.confirm.countdownText
                    ? React.createElement(IdentityTokenCountdown, { expiresAt: modalState.confirm.expiresAt })
                    : null,
                modalState.confirm.details?.length
                    ? React.createElement("dl", { className: "ps-modal-details", style: { margin: 0, display: "grid", gridTemplateColumns: "max-content 1fr", gap: "4px 12px" } },
                        ...modalState.confirm.details.flatMap((row) => {
                            const href = row.sessionId ? buildSessionLinkUrl(row.sessionId) : null;
                            return [
                                React.createElement("dt", { key: `${row.label}-t`, style: { color: "#94a3b8" } }, row.label),
                                React.createElement("dd", { key: `${row.label}-d`, style: { margin: 0, overflowWrap: "anywhere" } },
                                    row.text,
                                    href ? React.createElement("a", { href, target: "_blank", rel: "noopener noreferrer", style: { marginLeft: "8px" } }, "Open session") : null),
                            ];
                        }))
                    : null,
                isRegen
                    ? React.createElement("div", { className: "ps-modal-fields" },
                        React.createElement("label", { className: "ps-modal-field-label" },
                            "Distillation",
                            React.createElement("select", {
                                className: "ps-modal-input",
                                style: { flex: "1", padding: "4px 8px" },
                                value: extras.distillMode || "llm",
                                onChange: (event) => controller.updateConfirmExtras({ distillMode: event.currentTarget.value }),
                            },
                                React.createElement("option", { value: "llm" }, "Intelligent (LLM reads the whole transcript)"),
                                React.createElement("option", { value: "deterministic" }, "Fast (no LLM — tail + pointers)"),
                            ),
                        ),
                        (extras.distillMode || "llm") === "llm"
                            ? React.createElement(DistillerModelPickers, { controller, extras })
                            : null,
                        (extras.distillMode || "llm") === "llm"
                            ? React.createElement("textarea", {
                                className: "ps-modal-input ps-modal-textarea",
                                placeholder: "Distilling instructions (optional) — e.g. \"preserve every SQL snippet verbatim\"",
                                value: extras.instructions || "",
                                maxLength: 4000,
                                onChange: (event) => controller.updateConfirmExtras({ instructions: event.currentTarget.value }),
                            })
                            : null,
                    )
                    : null),
                React.createElement("div", { className: "ps-modal-footer" },
                    isAlert ? null : React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button",
                        onClick: modalState.confirm.cancelDenies ? () => controller.denyIdentityTokenPrompt(modalState.confirm.requestId) : close,
                    }, modalState.confirm.cancelLabel || "Cancel"),
                    React.createElement("button", {
                        type: "button",
                        className: `ps-modal-button ${isDestructive ? "is-danger" : "is-primary"}`,
                        onClick: () => (modalState.confirm.requestId
                            ? controller.allowIdentityTokenPrompt(modalState.confirm.requestId)
                            : controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM)).catch(() => {}),
                    }, modalState.confirm.confirmLabel)),
            ));
    }
    if (modal.type === "themePicker" && modalState.themePicker) {
        return renderListModal(modalState.themePicker, "Apply Theme", renderTouchScaleToggle());
    }
    // In switch-model mode the model/reasoning pickers retarget an existing
    // session, so the confirm action is "Switch Model", not "Create Session".
    // Before the last step, it only opens the next one.
    const pickerConfirmLabel = hasNextStep(modal) ? "Next" : modal.sessionOptions?.mode === "switchModel" ? "Switch Model" : "Create Session";
    if (modal.type === "modelPicker" && modalState.modelPicker) {
        return renderListModal(modalState.modelPicker, pickerConfirmLabel);
    }
    if (modal.type === "reasoningEffortPicker" && modalState.reasoningEffortPicker) {
        return renderListModal(modalState.reasoningEffortPicker, pickerConfirmLabel);
    }
    if (modal.type === "contextTierPicker" && modalState.contextTierPicker) {
        return renderListModal(modalState.contextTierPicker, pickerConfirmLabel);
    }
    if (modal.type === "sessionAgentPicker" && modalState.sessionAgentPicker) {
        // Every row is an agent now, so Enter always creates.
        const SORTS = [
            ["used", "Most used", "Ordered by how often YOU have started each agent"],
            ["name", "Name", "Alphabetical by agent name"],
            ["package", "Package", "Grouped by package name, then agent name"],
        ];
        const sandboxTab = modalState.sandboxTab;
        const createErrorBanner = modal.error
            ? React.createElement("div", { className: "ps-sandbox-refusal", role: "alert" },
                React.createElement("div", { className: "ps-sandbox-refusal__body" },
                    modal.error.code ? React.createElement("span", { className: "ps-sandbox-refusal__code" }, modal.error.code) : null,
                    React.createElement("span", { className: "ps-sandbox-refusal__message" }, modal.error.message),
                    modal.error.retryHint ? React.createElement("span", { className: "ps-sandbox-refusal__hint" }, modal.error.retryHint) : null))
            : null;
        const toolbar = React.createElement("div", { className: "ps-agent-picker-toolbar" },
            sandboxTab ? null : createErrorBanner,
            React.createElement("input", {
                type: "search",
                className: "ps-agent-picker-search",
                // The keyboard handler routes Escape/Enter/arrows from a
                // marked search box to the modal; see useKeyboardShortcuts.
                "data-modal-search": "true",
                placeholder: "Search agents, packages, tools…",
                value: modal.query || "",
                // Back from the tab "Sandbox", the focus stays where the person is.
                autoFocus: !modal.tab,
                "aria-label": "Search agents",
                onChange: (event) => controller.setAgentPickerQuery(event.target.value),
                // The list's own keys must still work from inside the box, but
                // every OTHER key has to stay here — the modal binds j and k to
                // move the selection, and without this you cannot type "kusto".
                onKeyDown: (event) => {
                    // Alt+←/→ changes the new session's identity (named in the footer hint).
                    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                        event.preventDefault();
                        event.stopPropagation();
                        controller.cycleSessionIdentity(event.key === "ArrowLeft" ? -1 : 1);
                        return;
                    }
                    const passes = ["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"];
                    if (!passes.includes(event.key)) event.stopPropagation();
                },
            }),
            React.createElement("div", { className: "ps-agent-picker-sorts", role: "group", "aria-label": "Sort agents" },
                SORTS.map(([value, label, title]) => React.createElement("button", {
                    key: value,
                    type: "button",
                    className: `ps-agent-picker-sort${(modal.sort || "used") === value ? " is-on" : ""}`,
                    title,
                    "aria-pressed": (modal.sort || "used") === value ? "true" : "false",
                    onClick: () => controller.setAgentPickerSort(value),
                }, label))),
        );
        const identity = modalState.sessionAgentPicker.identity;
        return renderListModal(modalState.sessionAgentPicker, "Create Session",
            sandboxTab?.block && modal.sandbox.selectedId ? React.createElement("span", { className: "ps-sandbox-block", role: "status" }, sandboxTab.block) : null,
            toolbar, sandboxTab ? {
                isBlocked: Boolean(sandboxTab.block) && (sandboxTab.isShown || Boolean(modal.sandbox.selectedId)),
                top: React.createElement(React.Fragment, null,
                    React.createElement(SessionDialogTabs, { controller, tab: sandboxTab.isShown ? "sandbox" : "agent" }),
                    createErrorBanner),
                line: React.createElement(SandboxLine, { controller, line: sandboxTab.line }),
                panel: sandboxTab.isShown ? React.createElement(SandboxTabPanel, { controller, view: sandboxTab }) : null,
            } : null, { bodyExtras: renderIdentitySection(identity), confirmDisabled: Boolean(identity && !identity.canCreate) });
    }
    if (modal.type === "sessionGroupPicker" && modalState.sessionGroupPicker) {
        return renderListModal(modalState.sessionGroupPicker, "Move");
    }
    if (modal.type === "artifactPicker" && modalState.artifactPicker) {
        return renderListModal(modalState.artifactPicker, modalState.artifactPicker.confirmLabel || "Open / Download");
    }
    if (modal.type === "sessionOwnerFilter" && modalState.sessionOwnerFilter) {
        const presentation = modalState.sessionOwnerFilter;
        const rows = Array.isArray(presentation.rows) ? presentation.rows : [];
        // Full-text match over the row's rendered text, so typing "sean" or
        // part of an email narrows the list. Indexes stay ORIGINAL so toggling
        // still targets the right filter entry.
        const needle = ownerFilterQuery.trim().toLowerCase();
        const rowText = (index) => {
            const row = rows?.[index];
            const runs = Array.isArray(row) ? row : normalizeLines([row])[0]?.runs || [];
            return runs.map((run) => run?.text || "").join("") || String(row?.text || "");
        };
        const visibleIndexes = (modal.items || [])
            .map((item, index) => index)
            .filter((index) => {
                if (!needle) return true;
                const item = (modal.items || [])[index] || {};
                return `${rowText(index)} ${item.label || ""} ${item.description || ""}`.toLowerCase().includes(needle);
            });
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-list", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, presentation.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("input", {
                    className: "ps-modal-input ps-modal-search",
                    "data-modal-search": "true",
                    value: ownerFilterQuery,
                    placeholder: "Search people…",
                    autoFocus: true,
                    onChange: (event) => setOwnerFilterQuery(event.currentTarget.value),
                    onKeyDown: (event) => { if (event.key === "Escape" && ownerFilterQuery) { event.stopPropagation(); setOwnerFilterQuery(""); } },
                }),
                React.createElement("div", { className: "ps-modal-grid" },
                    React.createElement("div", { ref: listModalRef, className: "ps-modal-list" },
                        visibleIndexes.length === 0
                            ? React.createElement("div", { className: "ps-empty-state" }, `No one matches "${ownerFilterQuery}".`)
                            : null,
                        visibleIndexes.map((index) => ((item) => React.createElement("button", {
                            key: item.id || index,
                            type: "button",
                            className: `ps-list-button ps-modal-list-button${index === modal.selectedIndex ? " is-selected" : ""}`,
                            onClick: () => controller.toggleSessionOwnerFilter(index),
                        },
                        React.createElement("div", { className: "ps-line ps-modal-list-line" },
                            React.createElement(Runs, {
                                runs: Array.isArray(rows?.[index])
                                    ? rows[index]
                                    : normalizeLines([rows?.[index]])[0]?.runs || [{ text: rows?.[index]?.text || "", color: rows?.[index]?.color }],
                                theme,
                            }))))((modal.items || [])[index] || {})),
                    ),
                    React.createElement("div", { className: "ps-modal-details" },
                        React.createElement("div", { className: "ps-modal-details-title" }, presentation.detailsTitle || "Details"),
                        normalizeLines(presentation.detailsLines || []).map((line, index) => React.createElement(Line, { key: `detail:${index}`, line, theme, className: "ps-modal-detail-line" })),
                    ),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button is-primary", onClick: close }, "Done")),
            ));
    }
    if (modal.type === "renameSession" && modalState.renameSession) {
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-narrow", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, modalState.renameSession.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("input", {
                    ref: renameInputRef,
                    className: "ps-modal-input",
                    value: modalState.renameSession.value,
                    placeholder: modalState.renameSession.placeholder,
                    onChange: (event) => controller.setRenameSessionValue(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length),
                    onKeyDown: (event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                        }
                    },
                    autoFocus: true,
                }),
                modalState.renameSession.lengthLine
                    ? React.createElement("div", {
                        className: `ps-modal-input-count${modalState.renameSession.atLimit ? " is-at-limit" : ""}`,
                        role: modalState.renameSession.atLimit ? "status" : undefined,
                    }, modalState.renameSession.lengthLine)
                    : null,
                React.createElement("div", { className: "ps-modal-details" },
                    normalizeLines(modalState.renameSession.helpLines || []).map((line, index) => React.createElement(Line, { key: `help:${index}`, line, theme, className: "ps-modal-detail-line" })),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Cancel"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-primary",
                        onClick: () => controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {}),
                    }, "Save")),
            ));
    }
    if (modal.type === "sessionGroupName" && modalState.sessionGroupName) {
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-narrow", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, modalState.sessionGroupName.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("input", {
                    ref: groupNameInputRef,
                    className: "ps-modal-input",
                    value: modalState.sessionGroupName.value,
                    placeholder: modalState.sessionGroupName.placeholder,
                    onChange: (event) => controller.setSessionGroupNameValue(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length),
                    onKeyDown: (event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                        }
                    },
                    autoFocus: true,
                }),
                React.createElement("div", { className: "ps-modal-details" },
                    normalizeLines(modalState.sessionGroupName.helpLines || []).map((line, index) => React.createElement(Line, { key: `help:${index}`, line, theme, className: "ps-modal-detail-line" })),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Cancel"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-primary",
                        onClick: () => controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {}),
                    }, modalState.sessionGroupName.mode === "rename" ? "Rename" : "Create and Move")),
            ));
    }
    if (modal.type === "sessionWorkspace" && modalState.sessionWorkspace) {
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-narrow", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, modalState.sessionWorkspace.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("input", {
                    ref: workspaceInputRef,
                    className: "ps-modal-input",
                    value: modalState.sessionWorkspace.value,
                    placeholder: modalState.sessionWorkspace.placeholder,
                    onChange: (event) => controller.setSetWorkspaceValue(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length),
                    onKeyDown: (event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                        }
                    },
                    autoFocus: true,
                }),
                React.createElement("div", { className: "ps-modal-details" },
                    normalizeLines(modalState.sessionWorkspace.detailsLines || []).map((line, index) => React.createElement(Line, { key: `detail:${index}`, line, theme, className: "ps-modal-detail-line" })),
                    normalizeLines(modalState.sessionWorkspace.helpLines || []).map((line, index) => React.createElement(Line, { key: `help:${index}`, line, theme, className: "ps-modal-detail-line" })),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Cancel"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-primary",
                        onClick: () => controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {}),
                    }, modalState.sessionWorkspace.confirmLabel)),
            ));
    }
    // Workflow Simplified (S9, O7): a Workflow row's Terminate menu: let started nodes finish, cancel now, or delete.
    if (modal.type === "terminatePicker" && modal.workflow) {
        const pick = (action) => () => {
            controller.pickTerminateAction(action).catch(() => {});
        };
        const ended = Boolean(modal.workflow.ended);
        const item = (action, label, note, disabled = false, className = "ps-modal-button") => React.createElement("button", {
            type: "button", className, disabled, "data-action": action,
            style: { width: "100%", justifyContent: "space-between", display: "flex", gap: 8 },
            onClick: pick(action),
        }, React.createElement("span", null, label), note ? React.createElement("span", { style: { color: "#94a3b8" } }, note) : null);
        // Review UI-14: a real modal dialog (ModalDialog): it takes focus and gives it back to its opener, Tab stays among
        // its choices and Enter or Space presses one; Escape closes it (the portal's modal keys), as the Stop dialog does.
        const titleId = `${confirmDialogId}-wf-terminate`;
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement(ModalDialog, { className: "ps-modal is-narrow", titleId },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title", id: titleId }, modal.title || "Workflow"),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕")),
                React.createElement("div", { className: "ps-modal-body", style: { padding: "10px 16px 16px", display: "flex", flexDirection: "column", gap: 8 } },
                    item("stop", "Let running nodes finish", ended ? "it has ended" : "Stop…", ended),
                    item("cancel", "Cancel now", ended ? "it has ended" : "running nodes are interrupted", ended),
                    item("delete", "Delete", ended ? null : "after it ends", !ended, "ps-modal-button is-danger")),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, ended ? "Close" : "Keep running"))));
    }
    if (modal.type === "terminatePicker") {
        const isBulk = Number(modal.bulkCount) > 1;
        const isSystemRestart = Boolean(modal.systemRestart);
        const sessionLabel = String(modal.sessionTitle || "").trim() || "this session";
        const bulkCount = Number(modal.bulkCount) || 0;
        const bodyText = isBulk
            ? `What should happen to the ${bulkCount} selected sessions? Choose an action; you'll be asked to confirm.`
            : isSystemRestart
                ? `How should "${sessionLabel}" be restarted? Choose a disposition; you'll be asked to confirm.`
            : `What should happen to "${sessionLabel}"? Choose an action; you'll be asked to confirm.`;
        const pick = (action) => () => {
            controller.pickTerminateAction(action).catch(() => {});
        };
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-narrow", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, modal.title || "Session Lifecycle"),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                // One body (review D7): the question and its choices scroll together.
                React.createElement("div", { className: "ps-modal-body ps-modal-stack is-choices" },
                    React.createElement("p", { style: { color: "#94a3b8", margin: 0 } }, bodyText),
                React.createElement("div", {
                    className: "ps-modal-fields",
                    style: { gap: 8 },
                },
                    modal.canRegenerate
                        ? React.createElement("button", {
                            type: "button",
                            className: "ps-modal-button",
                            style: { width: "100%", justifyContent: "flex-start" },
                            title: "Archive and distill the transcript, then rebuild context fresh at the next turn boundary. Facts, artifacts, sub-agents, sharing, schedule, and chat history are preserved.",
                            onClick: pick("regenerate"),
                        }, "Regenerate Context")
                        : null,
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-primary",
                        style: { width: "100%", justifyContent: "flex-start" },
                        onClick: pick("complete"),
                    }, isBulk ? `Mark ${bulkCount} Completed` : isSystemRestart ? "Complete & Restart" : "Mark Completed"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button",
                        style: { width: "100%", justifyContent: "flex-start" },
                        onClick: pick("cancel"),
                    }, isBulk ? `Cancel ${bulkCount} Sessions` : isSystemRestart ? "Terminate & Restart" : "Cancel Session"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-danger",
                        style: { width: "100%", justifyContent: "flex-start" },
                        onClick: pick("delete"),
                    }, isBulk ? `Hard Delete ${bulkCount} Sessions` : isSystemRestart ? "Hard Delete & Restart" : "Delete Session"),
                )),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Close")),
            ));
    }
    if (modal.type === "artifactUpload" && modalState.artifactUpload) {
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-narrow", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, modalState.artifactUpload.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("input", {
                    className: "ps-modal-input",
                    value: modalState.artifactUpload.value,
                    placeholder: modalState.artifactUpload.placeholder,
                    onChange: (event) => controller.setArtifactUploadValue(event.currentTarget.value, event.currentTarget.selectionStart || event.currentTarget.value.length),
                    autoFocus: true,
                }),
                React.createElement("div", { className: "ps-modal-details" },
                    normalizeLines(modalState.artifactUpload.helpLines || []).map((line, index) => React.createElement(Line, { key: `help:${index}`, line, theme, className: "ps-modal-detail-line" })),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button", onClick: close }, "Cancel"),
                    React.createElement("button", {
                        type: "button",
                        className: "ps-modal-button is-primary",
                        onClick: () => controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {}),
                    }, "Attach")),
            ));
    }

    const filterPresentation = modal.type === "logFilter"
        ? modalState.logFilter
        : modal.type === "filesFilter"
            ? modalState.filesFilter
            : modal.type === "historyFormat"
                ? modalState.historyFormat
                : null;
    if (filterPresentation) {
        return React.createElement("div", { className: "ps-modal-backdrop", onClick: close },
            React.createElement("div", { className: "ps-modal is-wide", onClick: (event) => event.stopPropagation() },
                React.createElement("div", { className: "ps-modal-header" },
                    React.createElement("div", { className: "ps-modal-title" }, filterPresentation.title),
                    React.createElement("button", { type: "button", className: "ps-modal-close", onClick: close, "aria-label": "Close", title: "Close" }, "✕"),
                ),
                React.createElement("div", { className: "ps-filter-grid" },
                    (modal.items || []).map((item, itemIndex) => {
                        const currentValue = modal.type === "filesFilter"
                            ? modalState.filesFilterState?.[item.id] || item.options?.[0]?.id
                            : modal.type === "historyFormat"
                                ? modalState.historyFormatState
                                : modalState.logsFilter?.[item.id] || item.options?.[0]?.id;
                        return React.createElement("div", { key: item.id || itemIndex, className: "ps-filter-column" },
                            React.createElement("div", { className: "ps-filter-title" }, item.label),
                            (item.options || []).map((option) => React.createElement("button", {
                                key: option.id,
                                type: "button",
                                className: `ps-filter-option${option.id === currentValue ? " is-selected" : ""}`,
                                onClick: () => {
                                    controller.dispatch({ type: "ui/modalSelection", index: itemIndex });
                                    if (modal.type === "historyFormat") {
                                        controller.dispatch({ type: "executionHistory/format", format: option.id });
                                    } else if (modal.type === "filesFilter") {
                                        controller.dispatch({ type: "files/filter", filter: { [item.id]: option.id } });
                                        controller.ensureFilesForScope(option.id).catch(() => {});
                                    } else {
                                        controller.dispatch({ type: "logs/filter", filter: { [item.id]: option.id } });
                                    }
                                },
                            }, option.label)),
                        );
                    }),
                ),
                React.createElement("div", { className: "ps-modal-footer" },
                    React.createElement("button", { type: "button", className: "ps-modal-button is-primary", onClick: close }, "Done")),
            ));
    }

    return null;
}

// Distiller model / effort / context-tier pickers for the regenerate confirm.
// The distiller runs on deployment machinery config rather than the served
// session's model, so these are explicit choices; empty means "deployment
// default". Effort and tier lists follow the SELECTED model, so an
// unsupported combination cannot be submitted.
function DistillerModelPickers({ controller, extras }) {
    const options = Array.isArray(extras.distillerModelOptions) ? extras.distillerModelOptions : [];
    const selected = options.find((m) => m.qualifiedName === extras.distillerModel) || null;
    const efforts = selected?.supportedReasoningEfforts || [];
    const tiers = selected?.supportedContextTiers || [];
    const labelClass = "ps-modal-field-label";
    const selectStyle = { flex: "1", padding: "4px 8px" };

    const pick = (patch) => controller.updateConfirmExtras(patch);

    return React.createElement(React.Fragment, null,
        React.createElement("label", { className: labelClass },
            "Distiller model",
            React.createElement("select", {
                className: "ps-modal-input",
                style: selectStyle,
                value: extras.distillerModel || "",
                // Switching model clears effort/tier: the previous values may
                // not exist on the new model.
                onChange: (event) => pick({
                    distillerModel: event.currentTarget.value,
                    distillerEffort: "",
                    distillerContextTier: "",
                }),
            },
                React.createElement("option", { value: "" }, "Deployment default"),
                options.map((m) => React.createElement("option", {
                    key: m.qualifiedName,
                    value: m.qualifiedName,
                }, m.qualifiedName)),
            ),
        ),
        efforts.length > 0
            ? React.createElement("label", { className: labelClass },
                "Reasoning",
                React.createElement("select", {
                    className: "ps-modal-input",
                    style: selectStyle,
                    value: extras.distillerEffort || "",
                    onChange: (event) => pick({ distillerEffort: event.currentTarget.value }),
                },
                    React.createElement("option", { value: "" }, "Model default"),
                    efforts.map((e) => React.createElement("option", { key: e, value: e }, e)),
                ),
            )
            : null,
        tiers.length > 0
            ? React.createElement("label", { className: labelClass },
                "Context",
                React.createElement("select", {
                    className: "ps-modal-input",
                    style: selectStyle,
                    value: extras.distillerContextTier || "",
                    onChange: (event) => pick({ distillerContextTier: event.currentTarget.value }),
                },
                    React.createElement("option", { value: "" }, "Model default"),
                    tiers.map((t) => React.createElement("option", { key: t, value: t },
                        t === "long_context" ? "long context (fits a larger transcript)" : t)),
                ),
            )
            : null,
    );
}

function ScopedModalLayer({ controller }) {
    const modal = useControllerSelector(controller, state => state.ui.modal);
    // Isolated MoA controllers own keyboard commands only while their dialog
    // is open. They must never install normal-workspace shortcuts globally.
    useKeyboardShortcuts(controller, false, !modal);
    return React.createElement(ModalLayer, { controller });
}

/**
 * Keep the session row a keyboard move selected on screen.
 *
 * Selection from elsewhere (a refresh, a deep link, MoA) never moves the list;
 * see the active-row reveal in SessionPane. An arrow or page key IN the list is
 * the user moving through it, so the row they land on must stay visible:
 * "nearest" scrolls only when the row is off screen, and only as far as needed.
 */
function revealKeyboardSessionRow(controller) {
    let frames = 0;
    const step = () => {
        // The highlighted row: a Terminated row the keyboard moved onto (Plan 3, R11), else the active session.
        const { selectedTerminatedRowId, activeSessionId } = controller.getState().sessions;
        const sessionId = selectedTerminatedRowId || activeSessionId;
        const row = sessionId
            ? [...document.querySelectorAll(".ps-session-list-button[data-session-id]")]
                .find((node) => node.dataset.sessionId === sessionId && node.offsetParent && !node.closest(".ps-modal"))
            : null;
        if (row) {
            row.scrollIntoView({ block: "nearest", inline: "nearest" });
            return;
        }
        // The new selection renders on the next frame or two.
        if (++frames < 4) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
}

function useKeyboardShortcuts(controller, mobile, suspended = false) {
    React.useEffect(() => {
        if (suspended) return undefined;
        const handler = (event) => {
            // A focused control that handled the key owns it. The diagnostics
            // seam answers ArrowUp/ArrowDown itself; letting the same keydown
            // fall through here moved the session selection as well — which
            // went unnoticed until per-session views made the newly selected
            // session open with its own (default) columns.
            if (event.defaultPrevented) return;
            const target = event.target;
            // A pane that answers its own keys (the Workspace tab's tree, say)
            // counts as typing: a letter there must not complete, cancel or
            // delete the session.
            const editable = target instanceof HTMLElement
                && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.tagName === "SELECT" || target.isContentEditable
                    || Boolean(target.closest("[data-own-keys]")));
            const modal = controller.getState().ui.modal;
            const visibleInspectorTabs = getVisibleInspectorTabs(controller);
            const currentInspectorTab = controller.getState().ui.inspectorTab;
            const focusRegion = controller.getState().ui.focusRegion;
            const isPlainShortcut = !event.metaKey && !event.ctrlKey && !event.altKey;
            const isShiftTheme = !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "T" && event.shiftKey;
            const isShiftModel = !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "N" && event.shiftKey;
            const selectVisibleInspectorTab = (delta) => {
                const nextTab = cycleTabs(visibleInspectorTabs, currentInspectorTab, delta);
                controller.selectInspectorTab(nextTab).catch(() => {});
            };

            if (!editable && isShiftTheme) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_THEME_PICKER).catch(() => {});
                return;
            }
            if (!editable && isShiftModel) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_MODEL_PICKER).catch(() => {});
                return;
            }

            if (modal && !editable) {
                if (event.key === "Escape" || (modal.type === "confirm" && event.key === "n")) {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.CLOSE_MODAL).catch(() => {});
                    return;
                }
                if (event.key === "Enter" || (modal.type === "confirm" && event.key === "y")) {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                    return;
                }
                if (modal.type === "sessionAgentPicker" && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                    event.preventDefault();
                    controller.cycleSessionIdentity(event.key === "ArrowLeft" ? -1 : 1);
                    return;
                }
                if (event.key === "Tab" && event.shiftKey) {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_PANE_PREV).catch(() => {});
                    return;
                }
                if (event.key === "Tab") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_PANE_NEXT).catch(() => {});
                    return;
                }
                if (event.key === "ArrowUp" || event.key === "k") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_PREV).catch(() => {});
                    return;
                }
                if (event.key === "ArrowDown" || event.key === "j") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_NEXT).catch(() => {});
                }
                return;
            }

            // An INPUT inside a list modal — the agent picker's search box, the
            // filter dialog's people search — must still answer the keys that
            // drive the modal. The block above is gated on !editable so that
            // typing "j" filters instead of moving the selection, which is
            // right; but it also swallowed Escape, Enter and the arrows, so
            // with the box focused the dialog could not be closed, confirmed
            // or navigated at all (its own hint said "Esc close" while Escape
            // did nothing). Only those four keys, and only for a box marked
            // as a modal's SEARCH field. Not every input in a modal: the
            // rename and group-name boxes confirm on Enter themselves (a
            // second confirm from here is a no-op only because the first
            // closes the modal synchronously — not a contract worth leaning
            // on), and in a text box the arrow keys mean the caret, not the
            // list. A textarea keeps Enter for newlines.
            // `editable` is a boolean, not the element — test the target.
            if (modal && editable && target instanceof HTMLElement && target.dataset.modalSearch === "true") {
                if (event.key === "Escape") {
                    // An input with text clears itself first (its own handler
                    // does that and stops propagation), so reaching here means
                    // the box is empty and Escape means close.
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.CLOSE_MODAL).catch(() => {});
                    return;
                }
                if (event.key === "Enter") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_CONFIRM).catch(() => {});
                    return;
                }
                if (event.key === "ArrowUp") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_PREV).catch(() => {});
                    return;
                }
                if (event.key === "ArrowDown") {
                    event.preventDefault();
                    controller.handleCommand(UI_COMMANDS.MODAL_NEXT).catch(() => {});
                    return;
                }
                return;
            }

            if (editable) {
                return;
            }

            if (event.key === "r" && isPlainShortcut && focusRegion !== "prompt") {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.REFRESH).catch(() => {});
                return;
            }
            if (event.key === "n" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.NEW_SESSION).catch(() => {});
                return;
            }
            if (
                focusRegion === "inspector"
                && currentInspectorTab === "files"
                && (
                    (event.key === "u" && isPlainShortcut)
                    || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")
                )
            ) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_ARTIFACT_UPLOAD).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "files" && event.key === "a" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.DOWNLOAD_SELECTED_FILE).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "files" && event.key === "x" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.DELETE_SELECTED_FILE).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "files" && event.key === "o" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_SELECTED_FILE).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "files" && event.key === "f" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_FILES_FILTER).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "stats" && event.key === "f" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.TOGGLE_STATS_VIEW).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "files" && event.key === "v" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.TOGGLE_FILE_PREVIEW_FULLSCREEN).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "logs" && event.key === "t" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.TOGGLE_LOG_TAIL).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "logs" && event.key === "f" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_LOG_FILTER).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "history" && event.key === "f" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_HISTORY_FORMAT).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "history" && event.key === "r" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.REFRESH_EXECUTION_HISTORY).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && currentInspectorTab === "history" && event.key === "a" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.EXPORT_EXECUTION_HISTORY).catch(() => {});
                return;
            }
            if (event.key === "a" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_ARTIFACT_PICKER).catch(() => {});
                return;
            }
            if (event.key === "p" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.FOCUS_PROMPT).catch(() => {});
                return;
            }
            if (event.key === "c" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.CANCEL_SESSION).catch(() => {});
                return;
            }
            if (event.key === "d" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.DONE_SESSION).catch(() => {});
                return;
            }
            if (event.key === "D" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.DELETE_SESSION).catch(() => {});
                return;
            }
            if (event.key === "m" && isPlainShortcut && focusRegion === "inspector") {
                event.preventDefault();
                selectVisibleInspectorTab(1);
                return;
            }
            if (event.key === "[" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.GROW_LEFT_PANE).catch(() => {});
                return;
            }
            if (event.key === "]" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.GROW_RIGHT_PANE).catch(() => {});
                return;
            }
            if (event.key === "{" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.SHRINK_SESSION_PANE).catch(() => {});
                return;
            }
            if (event.key === "}" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.GROW_SESSION_PANE).catch(() => {});
                return;
            }
            if (focusRegion === "inspector" && event.key === "ArrowLeft") {
                event.preventDefault();
                selectVisibleInspectorTab(-1);
                return;
            }
            if (focusRegion === "inspector" && event.key === "ArrowRight") {
                event.preventDefault();
                selectVisibleInspectorTab(1);
                return;
            }
            if (focusRegion === "sessions" && (event.key === "ArrowUp" || event.key === "k")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.MOVE_SESSION_UP)
                    .then(() => revealKeyboardSessionRow(controller)).catch(() => {});
                return;
            }
            if (focusRegion === "sessions" && (event.key === "ArrowDown" || event.key === "j")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.MOVE_SESSION_DOWN)
                    .then(() => revealKeyboardSessionRow(controller)).catch(() => {});
                return;
            }
            if (focusRegion === "sessions" && event.ctrlKey && event.key.toLowerCase() === "g" && !event.metaKey && !event.altKey) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_MOVE_TO_GROUP).catch(() => {});
                return;
            }
            if (focusRegion === "sessions" && (event.key === "PageUp" || (event.ctrlKey && event.key.toLowerCase() === "u"))) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.PAGE_UP)
                    .then(() => revealKeyboardSessionRow(controller)).catch(() => {});
                return;
            }
            if (focusRegion === "sessions" && (event.key === "PageDown" || (event.ctrlKey && event.key.toLowerCase() === "d"))) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.PAGE_DOWN)
                    .then(() => revealKeyboardSessionRow(controller)).catch(() => {});
                return;
            }
            if (focusRegion === "sessions" && event.key === "t" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.OPEN_RENAME_SESSION).catch(() => {});
                return;
            }
            if (!mobile && (event.key === "PageUp" || (event.ctrlKey && event.key.toLowerCase() === "u"))) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.PAGE_UP).catch(() => {});
                return;
            }
            if (!mobile && (event.key === "PageDown" || (event.ctrlKey && event.key.toLowerCase() === "d"))) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.PAGE_DOWN).catch(() => {});
                return;
            }
            if (!mobile && event.key === "g" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.SCROLL_TOP).catch(() => {});
                return;
            }
            if (!mobile && event.key === "G" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.SCROLL_BOTTOM).catch(() => {});
                return;
            }
            if (focusRegion !== "prompt" && event.key === "h" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.FOCUS_LEFT).catch(() => {});
                return;
            }
            if (focusRegion !== "prompt" && event.key === "l" && isPlainShortcut) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.FOCUS_RIGHT).catch(() => {});
                return;
            }
            // The Files tab is a LIST, so arrows/j/k must move the selection
            // there the same way they do in the session list — otherwise they
            // fall through to the generic scroll below and the artifact list
            // cannot be driven from the keyboard at all. Must precede the
            // scroll fallback.
            if (!mobile && focusRegion === "inspector" && currentInspectorTab === "files"
                && (event.key === "ArrowUp" || event.key === "k")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.MOVE_FILE_UP).catch(() => {});
                return;
            }
            if (!mobile && focusRegion === "inspector" && currentInspectorTab === "files"
                && (event.key === "ArrowDown" || event.key === "j")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.MOVE_FILE_DOWN).catch(() => {});
                return;
            }
            if (!mobile && (event.key === "ArrowUp" || event.key === "k")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.SCROLL_UP).catch(() => {});
                return;
            }
            if (!mobile && (event.key === "ArrowDown" || event.key === "j")) {
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.SCROLL_DOWN).catch(() => {});
                return;
            }
            if (!mobile && event.key === "Escape") {
                // In full screen or zen, Escape steps down a level (their own
                // handler); taking it here left the person stuck there.
                const root = controller.getState();
                const ui = root.ui;
                if (ui.canvasOpen && (ui.canvasZen || ui.canvasMaximized) && !activeSessionIsWorkflow(root)) return;
                event.preventDefault();
                controller.handleCommand(UI_COMMANDS.FOCUS_SESSIONS).catch(() => {});
            }
        };

        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, [controller, mobile, suspended]);
}

function formatAdminPrincipalLabel(principal) {
    if (!principal) return "Unknown user";
    const name = String(principal.displayName || "").trim();
    const email = String(principal.email || "").trim();
    if (name && email && name.toLowerCase() !== email.toLowerCase()) return `${name} <${email}>`;
    if (name) return name;
    if (email) return email;
    const provider = String(principal.provider || "").trim();
    const subject = String(principal.subject || "").trim();
    return [provider, subject].filter(Boolean).join(":") || "user";
}

function ThemeSoundControl({ setting, theme, onChange }) {
    const value = setting || { on: false, volume: 35 };
    const set = (patch) => onChange({ ...value, ...patch });
    return React.createElement("div", { className: "ps-reading-control is-stacked ps-theme-sound-control" },
        React.createElement("label", { className: "ps-reading-switch" },
            React.createElement("input", {
                type: "checkbox",
                role: "switch",
                checked: value.on,
                "aria-checked": value.on,
                onChange: (event) => {
                    // Inside the click, so the browser allows the sound to start.
                    if (event.target.checked) themeSoundPlayer().prime();
                    set({ on: event.target.checked });
                },
            }),
            "Theme sounds"),
        React.createElement("label", { className: "ps-reading-width" },
            React.createElement("span", null, "Volume"),
            React.createElement("input", {
                type: "range",
                min: 0,
                max: 100,
                step: 5,
                value: value.volume,
                "aria-label": "Theme sound volume",
                onChange: (event) => set({ volume: Number(event.target.value) }),
            }),
            React.createElement("span", null, String(value.volume))),
        theme?.sound
            ? null
            : React.createElement("p", { className: "ps-admin-console__hint" }, "This theme has no sound."));
}

const CODE_FONT_LABELS = { theme: "Theme default", jetbrains: "JetBrains Mono", geist: "Geist Mono", system: "System" };

/** The desktop buttons and phone picker use the same code font choices. */
function CodeFontControl({ value, onChange }) {
    const current = normalizeCodeFont(value) || "theme";
    return React.createElement("div", { className: "ps-reading-control is-stacked ps-code-font-control" },
        React.createElement("div", { className: "ps-reading-width" },
            React.createElement("span", null, "Code font"),
            React.createElement("span", { className: "ps-reading-align", role: "group", "aria-label": "Code font" },
                Object.entries(CODE_FONT_LABELS).map(([id, label]) => React.createElement("button", {
                    key: id,
                    type: "button",
                    className: current === id ? "is-on" : "",
                    "aria-pressed": current === id,
                    onClick: () => onChange(id),
                }, label)))));
}

function MobileThemeSoundRows({ setting, theme, onChange }) {
    const value = setting || { on: true, volume: 40 };
    const set = (patch) => onChange({ ...value, ...patch });
    return React.createElement(React.Fragment, null,
        React.createElement("label", { className: "ps-mobile-setting-row" },
            React.createElement("span", null, "Theme sounds",
                React.createElement("small", null, theme?.sound ? "On this phone" : "This theme has no sound")),
            React.createElement("input", {
                type: "checkbox",
                role: "switch",
                checked: value.on,
                onChange: (event) => {
                    // Inside the tap, so the browser allows the sound to start.
                    if (event.target.checked) themeSoundPlayer().prime();
                    set({ on: event.target.checked });
                },
            })),
        value.on
            ? React.createElement("label", { className: "ps-mobile-setting-row ps-mobile-volume-row" },
                React.createElement("span", null, "Volume"),
                React.createElement("input", {
                    type: "range",
                    min: 0,
                    max: 100,
                    step: 5,
                    value: value.volume,
                    "aria-label": "Theme sound volume",
                    onChange: (event) => set({ volume: Number(event.target.value) }),
                }),
                React.createElement("span", { className: "ps-mobile-volume-value" }, String(value.volume)))
            : null);
}

function AppearanceSettingsPane({ controller, mobile = false }) {
    const reading = useControllerSelector(controller, (state) => state.ui.chatReading);
    const themeSound = useControllerSelector(controller, (state) => state.ui.themeSound);
    const themeSoundMobile = useControllerSelector(controller, (state) => state.ui.themeSoundMobile);
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const touchScale = useControllerSelector(controller, state => state.ui.touchScale);
    const codeFont = useControllerSelector(controller, (state) => state.ui.codeFont);
    const setCodeFont = (next) => controller.dispatch({ type: "ui/codeFont", codeFont: next });
    // Phone only: which people's sessions the list shows. The phone toolbar
    // has no room for the funnel the desktop keeps beside New session.
    const ownerFilterSummary = useControllerSelector(controller, (state) => {
        const filter = state.sessions?.ownerFilter;
        if (!filter || filter.all) return "Everyone";
        const parts = [];
        if (filter.includeMe) parts.push("Me");
        if (filter.includeShared) parts.push("Shared");
        const others = Array.isArray(filter.ownerKeys) ? filter.ownerKeys.length : 0;
        if (others) parts.push(`${others} ${others === 1 ? "person" : "people"}`);
        if (filter.includeSystem) parts.push("System");
        if (filter.includeUnowned) parts.push("Unowned");
        return parts.length ? parts.join(", ") : "Nobody";
    });
    if (mobile) return React.createElement("section", { className: "ps-appearance", "aria-label": "Appearance" },
        React.createElement("h3", null, "Appearance"),
        React.createElement("label", { className: "ps-mobile-setting-row" },
            React.createElement("span", null, "Touch-size controls"),
            React.createElement("input", { type: "checkbox", role: "switch", checked: Boolean(touchScale),
                onChange: event => controller.dispatch({ type: "ui/touchScale", enabled: event.target.checked }) })),
        React.createElement("button", { type: "button", className: "ps-mobile-setting-row",
            onClick: () => controller.openThemePicker() },
            React.createElement("span", null, "Theme"), React.createElement("span", null, getTheme(themeId)?.label || themeId, " ›")),
        React.createElement("label", { className: "ps-mobile-setting-row" },
            React.createElement("span", null, "Code font"),
            React.createElement("select", {
                className: "ps-mobile-setting-select",
                "aria-label": "Code font",
                value: normalizeCodeFont(codeFont) || "theme",
                onChange: (event) => setCodeFont(event.target.value),
            }, Object.entries(CODE_FONT_LABELS).map(([id, label]) => React.createElement("option", { key: id, value: id }, label)))),
        React.createElement("button", { type: "button", className: "ps-mobile-setting-row",
            "aria-label": "Filter sessions",
            onClick: () => controller.handleCommand(UI_COMMANDS.OPEN_SESSION_FILTER).catch(() => {}) },
            React.createElement("span", null, "Show sessions from"),
            React.createElement("span", null, ownerFilterSummary, " ›")),
        React.createElement(MobileThemeSoundRows, {
            setting: themeSoundMobile,
            theme: getTheme(themeId),
            onChange: (next) => controller.dispatch({ type: "ui/themeSound", device: "mobile", themeSound: next }),
        }),
        React.createElement("fieldset", { disabled: true, className: "ps-mobile-desktop-only" },
            React.createElement("label", { className: "ps-mobile-setting-row" },
                React.createElement("span", null, "Reading column", React.createElement("small", null, "desktop only")),
                React.createElement("input", { type: "checkbox", role: "switch", checked: Boolean(reading?.on), readOnly: true }))));
    return React.createElement("section", { className: "ps-appearance", "aria-label": "Appearance" },
        React.createElement("h3", null, "Appearance"),
        React.createElement("fieldset", { className: "ps-appearance__desktop" },
            React.createElement(ChatReadingControl, {
                reading,
                onChange: (next) => controller.dispatch({ type: "ui/chatReading", reading: next }),
            }),
            React.createElement(ThemeSoundControl, {
                setting: themeSound,
                theme: getTheme(themeId),
                onChange: (next) => controller.dispatch({ type: "ui/themeSound", themeSound: next }),
            }),
            React.createElement(CodeFontControl, { value: codeFont, onChange: setCodeFont })));
}

function AdminConsolePanel({ controller, mobile = false, navigation = null }) {
    const view = useControllerSelector(controller, selectAdminConsole, shallowEqualObject);
    const features = useControllerSelector(controller, state => state.admin.features);
    const motds = useControllerSelector(controller, state => state.admin.motds);
    const motdImages = useControllerSelector(controller, state => state.motd.images);
    const motdReadable = useControllerSelector(controller, canReadMotd);
    const featureWorkers = useControllerSelector(controller, state => state.admin.workers);
    const featureRole = useControllerSelector(controller, state => state.auth?.authorization?.role);
    const packages = view.packages || {};
    const mobileScrollRef = React.useRef(null);
    const mobileScrollPositions = React.useRef(new Map());
    const mobilePath = (navigation?.path || []).filter(step => step.kind !== "overlay");
    const mobilePage = mobilePath.at(-1);
    const mobilePageKey = JSON.stringify(mobilePath);
    React.useLayoutEffect(() => {
        const node = mobileScrollRef.current;
        if (!node) return;
        node.scrollTop = mobileScrollPositions.current.get(mobilePageKey) || 0;
        if (mobilePath.length && navigation.path.at(-1)?.kind !== "overlay")
            node.parentElement.querySelector(".ps-admin-mobile-header h2")?.focus({ preventScroll: true });
    }, [mobilePageKey]);
    const showPackages = view.section === "packages";
    const showWorkers = view.section === "workers";
    const showFeatures = view.section === "features";
    const showWebhooks = view.section === "webhooks";
    const showAppearance = view.section === "appearance";
    const showConnected = view.section === "connected";
    const showMotd = view.section === "motd";
    const showSandboxes = view.section === "sandboxes";
    const sandboxesSection = showSandboxes
        ? React.createElement(AdminToolsSandboxesPane, { controller, view, mobile })
        : null;
    const motdSection = showMotd
        ? React.createElement(MotdAdminPanel, { controller, state: motds, images: motdImages, canRead: motdReadable, mobile,
            isAdmin: view.isAdmin && (!featureRole || featureRole === "admin" || featureRole === "anonymous") })
        : null;
    const featureSection = showFeatures
        ? React.createElement(FeatureFlagsPanel, { controller, features, mobile,
            workers: featureWorkers?.list || [], workersError: featureWorkers?.error,
            hasSandboxProvider: view.sandboxes?.capabilities?.hasManagedProviders === true,
            isAdmin: view.isAdmin && (!featureRole || featureRole === "admin" || featureRole === "anonymous") })
        : null;
    const webhookSection = showWebhooks
        ? React.createElement(WebhookPanel, {
            controller,
            isAdmin: view.isAdmin && (!featureRole || featureRole === "admin" || featureRole === "anonymous"),
            activeSessionId: controller?.getState?.()?.activeSessionId ?? null,
        })
        : null;
    const [providerSheet, setProviderSheet] = React.useState(null);
    const [providerSheetBusy, setProviderSheetBusy] = React.useState(false);
    const [providerSheetError, setProviderSheetError] = React.useState(null);
    // Workspace pane geometry: user-resizable (drag the pane's left edge for
    // width, the Preview header for the tree/preview split), persisted.
    const [wsLayout, setWsLayout] = React.useState(() => {
        const defaults = { wsWidth: 440, treePct: 44, navWidth: 240 };
        try {
            return { ...defaults, ...JSON.parse(window.localStorage.getItem("ps-admin-ws-layout") || "{}") };
        } catch {
            return defaults;
        }
    });
    const updateWsLayout = React.useCallback((patch) => {
        setWsLayout((prev) => {
            const next = { ...prev, ...patch };
            next.wsWidth = Math.min(900, Math.max(300, Math.round(next.wsWidth)));
            next.treePct = Math.min(85, Math.max(15, next.treePct));
            next.navWidth = Math.min(420, Math.max(170, Math.round(next.navWidth ?? 240)));
            try { window.localStorage.setItem("ps-admin-ws-layout", JSON.stringify(next)); } catch { /* private mode */ }
            return next;
        });
    }, []);
    // Settings-tree column resize: drag the tree's right edge (persisted with
    // the other pane geometry under the sanctioned ps-admin-ws-layout key).
    const startNavDrag = React.useCallback((event) => {
        event.preventDefault();
        document.body.style.cursor = "col-resize";
        const startX = event.clientX;
        const startWidth = wsLayout.navWidth ?? 240;
        const onMove = (move) => updateWsLayout({ navWidth: startWidth + (move.clientX - startX) });
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            document.body.style.cursor = "";
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }, [wsLayout.navWidth, updateWsLayout]);

    const onClose = React.useCallback(() => {
        controller.closeAdminConsole();
    }, [controller]);
    const closeProviderSheet = React.useCallback(() => {
        setProviderSheet(null);
        setProviderSheetBusy(false);
        setProviderSheetError(null);
        // The sheet's own error is local state and goes with it. The PANE
        // banner is not: a failed mutation writes it into the store, and
        // nothing cleared it until the next mutation succeeded — so Cancel
        // left a red band describing a change that was abandoned.
        controller.dismissAdminModelProviderMutationError();
    }, [controller]);
    useMobileAdminOverlay(navigation || { path: [] }, mobile, Boolean(providerSheet), "provider-sheet", closeProviderSheet);
    const submitProvider = React.useCallback(async (input) => {
        setProviderSheetBusy(true);
        setProviderSheetError(null);
        const outcome = providerSheet?.update
            ? await controller.updateAdminProviderCredential({
                name: input.name, credentials: input.credentials, shared: input.shared === true,
            })
            : await controller.createAdminProvider(input);
        setProviderSheetBusy(false);
        if (!outcome?.ok) {
            setProviderSheetError(outcome?.error || `The provider key could not be ${providerSheet?.update ? "updated" : "created"}.`);
            return;
        }
        closeProviderSheet();
    }, [closeProviderSheet, controller, providerSheet]);

    // Title only. The signed-in person is already in the portal header, and
    // the way out is the toolbar's Mode cluster (Workspace) \u2014 a \u2715 here was a
    // second, unlabelled way to do the same thing.
    const header = React.createElement("header", { className: "ps-admin-console__header" },
        React.createElement("h2", null, view.isAdmin ? "Admin Console" : "Settings"),
        view.isAdmin ? React.createElement("small", null, view.adminPolicyLabel) : null);

    const providerSection = React.createElement(AdminModelProvidersSection, {
        controller,
        view,
        mobile,
        // One failure should say itself once. While a sheet is open it shows
        // the message itself, and the pane printed the SAME text behind it.
        sheetOpen: Boolean(providerSheet),
        // Open clean: a banner from a previous, abandoned attempt must not
        // greet the next one.
        onAddPersonal: () => { controller.dismissAdminModelProviderMutationError(); setProviderSheet({ shared: false, github: true }); },
        onAddShared: () => { controller.dismissAdminModelProviderMutationError(); setProviderSheet({ shared: true, github: false }); },
        // Carry the scope: a shared provider rotates through the admin-only op,
        // a personal one through the owner's. Without this the sheet defaults
        // to personal and a shared rotation would 404 on its own name.
        onUpdatePersonal: (provider) => {
            controller.dismissAdminModelProviderMutationError();
            setProviderSheet({ update: provider, shared: provider.class === "shared" });
        },
    });

    const tree = React.createElement(AdminSettingsTree, { controller, view, mobile, navigation });
    const detail = React.createElement(AdminPackageDetailPane, { controller, view, mobile });
    const workspacePane = showPackages && packages.selectedName
        ? React.createElement(AdminPackageWorkspacePane, { controller, view, layout: wsLayout, onLayout: updateWsLayout })
        : null;
    const dialog = packages.addDialog?.open
        ? React.createElement(AdminAddPackageDialog, { controller, dialog: packages.addDialog })
        : null;
    const createProviderDialog = providerSheet
        ? React.createElement(CreateProviderSheet, {
            mobile,
            types: view.modelProviders?.providerTypes || [],
            existingNames: [
                ...(view.modelProviders?.sharedProviders || []),
                ...(view.modelProviders?.myProviders || []),
            ].map((provider) => provider.name),
            isAdmin: view.isAdmin,
            initialShared: providerSheet.shared,
            updateProvider: providerSheet.update || null,
            initialType: providerSheet.github
                ? (view.modelProviders?.providerTypes || []).find((type) => /github/i.test(type.id))?.id || ""
                : (providerSheet.update?.typeId || ""),
            initialName: providerSheet.update?.name || "",
            busy: providerSheetBusy,
            error: providerSheetError,
            // Editing a field is the person answering the error. Leaving the
            // old failure sitting under the input while they retype makes it
            // look like the new value is already rejected.
            onDirty: () => setProviderSheetError(null),
            onCancel: closeProviderSheet,
            onConfirm: submitProvider,
        })
        : null;

    if (mobile) {
        const section = mobilePath[1]?.section;
        const sectionTitles = { appearance: "Appearance", connected: CONNECTED_SESSIONS_TITLE, providers: "Model Providers", sandboxes: "Sandboxes",
            features: "Feature flags", webhooks: "Webhooks", packages: "Packages", workers: "Workers", motd: "Message of the day" };
        const title = mobilePage?.kind === "file" ? mobilePage.path
            : mobilePage?.kind === "package" ? packages.selectedName
            : mobilePath.length > 1 ? sectionTitles[section] : view.isAdmin ? "Admin Console" : "Settings";
        const parentTitle = mobilePage?.kind === "file" ? packages.selectedName
            : mobilePage?.kind === "package" ? "Packages" : mobilePath.length > 1 ? "Settings" : "Sessions";
        let body;
        if (mobilePath.length <= 1) {
            body = React.createElement(AdminMobileSettingsList, { controller, view, navigation });
        } else if (mobilePage?.kind === "file") {
            body = React.createElement(AdminPackageWorkspacePane, { controller, view, mobile: true, previewOnly: true });
        } else if (mobilePage?.kind === "package") {
            body = React.createElement("div", { className: "ps-admin-mobile-stack" },
                detail);
        } else if (section === "packages") {
            body = tree;
        } else if (section === "workers") {
            body = React.createElement(AdminWorkersPane, { controller, view, mobile: true });
        } else if (section === "sandboxes") {
            body = sandboxesSection;
        } else {
            body = section === "appearance" ? React.createElement(AppearanceSettingsPane, { controller, mobile: true })
                : section === "connected" ? React.createElement(ConnectedSessionsPane, { controller, mobile: true, buildSessionLink: buildSessionLinkUrl })
                : section === "motd" ? motdSection
                : section === "features" ? featureSection
                : section === "webhooks" ? webhookSection
                : providerSection;
        }
        return React.createElement("div", { className: "ps-admin-console is-mobile" },
            React.createElement("header", { className: "ps-admin-mobile-header" },
                React.createElement("button", { type: "button", className: "ps-admin-back", onClick: navigation?.back,
                    "aria-label": `Back to ${parentTitle}` }, `‹ ${parentTitle}`),
                React.createElement("h2", { tabIndex: -1 }, title)),
            view.loadError ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, view.loadError) : null,
            React.createElement("div", { ref: mobileScrollRef, className: "ps-admin-mobile-body", "data-level": Math.max(0, mobilePath.length - 1),
                onScroll: event => mobileScrollPositions.current.set(mobilePageKey, event.currentTarget.scrollTop) },
                body,
                mobilePage?.kind === "package"
                    ? React.createElement(AdminPackageWorkspacePane, { controller, view, mobile: true,
                        onFile: path => navigation.drill({ kind: "file", path }) })
                    : null,
                mobilePage?.kind === "package" && packages.detail?.canManage
                    ? React.createElement("section", { className: "ps-admin-mobile-danger", "aria-label": "Package danger area" },
                        React.createElement("h3", null, "Danger area"),
                        React.createElement("p", null, "Delete this package and every version. This cannot be undone."),
                        React.createElement("button", { type: "button", className: "ps-mini-button is-danger",
                            disabled: Boolean(packages.detail.actionPending),
                            onClick: () => confirmAdminPackageDelete(controller, packages.detail,
                                () => navigation.back(navigation.path)) }, "Delete"))
                    : null),
            createProviderDialog);
    }

    return React.createElement("div", { className: "ps-admin-console is-workspace" },
        header,
        view.loadError ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, view.loadError) : null,
        React.createElement("div", {
            className: "ps-admin-workspace",
            style: workspacePane
                ? { gridTemplateColumns: `${wsLayout.navWidth}px minmax(0, 1fr) minmax(0, ${wsLayout.wsWidth}px)` }
                : { gridTemplateColumns: `${wsLayout.navWidth}px minmax(0, 1fr)` },
        },
            React.createElement("div", { className: "ps-admin-nav" },
                tree,
                React.createElement("div", {
                    className: "ps-admin-nav__resize",
                    onPointerDown: startNavDrag,
                    role: "separator",
                    "aria-orientation": "vertical",
                    "aria-label": "Resize settings column",
                })),
            React.createElement("div", { className: "ps-admin-main" },
                showPackages
                    ? detail
                    : showWorkers
                        ? React.createElement(AdminWorkersPane, { controller, view })
                        : showSandboxes
                            ? sandboxesSection
                            : showAppearance
                                ? React.createElement(AppearanceSettingsPane, { controller })
                                : showConnected
                                ? React.createElement(ConnectedSessionsPane, { controller, buildSessionLink: buildSessionLinkUrl })
                                : showMotd ? motdSection : showFeatures ? featureSection : showWebhooks ? webhookSection : providerSection),
            workspacePane),
        dialog,
        createProviderDialog);
}

// The Find box searches packages only, so only package rows show a match.
// The text sits in its own inline span: the name column is a flex column, and
// a bare <mark> beside bare text would become its own line.
function highlightPackageQuery(text, query) {
    const value = String(text || "");
    const needle = String(query || "").trim();
    if (!needle) return value;
    const at = value.toLowerCase().indexOf(needle.toLowerCase());
    if (at < 0) return value;
    return [
        value.slice(0, at),
        React.createElement("mark", { key: "hit", className: "ps-admin-tree__mark" }, value.slice(at, at + needle.length)),
        value.slice(at + needle.length),
    ];
}

function AdminMobileSettingsList({ controller, view, navigation }) {
    const summaries = { appearance: "Touch size and theme", connected: "Sessions that use your sign-in, and revoke", providers: "Your model connections and defaults",
        sandboxes: "Named sandboxes and defaults",
        features: "Deployment capabilities", webhooks: "Connectors, bindings, signals, and receipts",
        agents: "Browse and manage published packages",
        motd: "Read announcements", workers: "Live workers and health" };
    const rows = (view.settingsTree || []).filter(row => row.kind === "section");
    const deployment = row => view.isAdmin && ["features", "workers"].includes(row.id);
    const render = row => React.createElement("button", { key: row.id, type: "button", className: "ps-mobile-setting-row",
        "aria-label": row.label, onClick: () => {
            const section = row.id === "agents" ? "packages" : row.id;
            navigation.drill({ kind: "section", section });
            if (section === "providers") controller.setAdminModelProviderPage("mine");
            if (section === "sandboxes") controller.setAdminToolsSandboxPage("mine");
        } },
        React.createElement("span", null, React.createElement("strong", null, row.label),
            React.createElement("small", null, summaries[row.id])),
        React.createElement("span", { "aria-hidden": true }, "›"));
    return React.createElement("nav", { className: "ps-admin-mobile-settings", "aria-label": "Settings sections" },
        rows.filter(row => !deployment(row)).map(render),
        rows.some(deployment) ? React.createElement("h3", null, "Deployment") : null,
        rows.filter(deployment).map(render));
}

function AdminSettingsTree({ controller, view, mobile = false, navigation = null }) {
    const packages = view.packages || {};
    const query = packages.query || "";
    const field = packages.queryField || "all";
    const renderRow = (row) => {
        if (row.kind === "group") {
            const count = row.total != null && row.total !== row.count
                ? `${row.count} of ${row.total}`
                : String(row.count ?? 0);
            return React.createElement("div", { key: row.id, className: "ps-admin-tree__group" },
                row.label, React.createElement("span", { className: "ps-admin-tree__count" }, count));
        }
        const onClick = row.kind === "package"
            // The selector says WHICH copy this row is — one name can be a
            // shared package and a user copy at once (scope shadowing).
            ? () => {
                const selector = {
                    scope: row.scope === "shared" ? "shared" : "user",
                    ...(row.scope !== "shared" && row.owner?.provider && row.owner?.subject
                        ? { owner: { provider: row.owner.provider, subject: row.owner.subject } } : {}),
                };
                if (mobile) navigation.drill({ kind: "package", name: row.name, selector });
                else void controller.selectAdminPackage(row.name, selector);
            }
            : () => {
                if (row.id === "providers" || row.id === "myProviders") {
                    controller.setAdminSection("providers");
                    controller.setAdminModelProviderPage("mine");
                } else if (row.id === "sharedProviders") {
                    controller.setAdminSection("providers");
                    controller.setAdminModelProviderPage("shared");
                } else if (row.id === "sandboxes" || row.id === "mySandboxes") {
                    controller.setAdminSection("sandboxes");
                    controller.setAdminToolsSandboxPage("mine");
                } else if (row.id.startsWith("sandboxExt:") && row.contributionId) {
                    controller.setAdminSection("sandboxes");
                    controller.setAdminToolsSandboxPage(`ext:${row.contributionId}`);
                } else if (row.id === "features") {
                    controller.setAdminSection("features");
                } else if (row.id === "webhooks") {
                    controller.setAdminSection("webhooks");
                } else if (row.id === "appearance" || row.id === "connected") {
                    controller.setAdminSection(row.id);
                } else if (row.id === "motd") {
                    controller.setAdminSection("motd");
                } else {
                    controller.setAdminSection(row.id === "agents" ? "packages" : "workers");
                }
            };
        return React.createElement("button", {
            key: row.id,
            type: "button",
            className: `ps-admin-tree__row depth-${row.depth}${row.selected ? " is-selected" : ""}${row.kind === "package" && !row.enabled ? " is-disabled" : ""}`,
            onClick,
        },
            // A user-scope package shows WHOSE it is, using the same
            // owner-initials chip the session rows use, so "[ad]" means
            // the same thing on both sides of the app. Shared packages
            // belong to the deployment, so they keep the scope badge.
            row.kind === "package"
                ? (row.ownerBadge
                    ? React.createElement(OwnerAvatar, { badge: row.ownerBadge })
                    : React.createElement("span", {
                        className: "ps-scope-badge is-shared",
                        title: "shared with the whole deployment",
                    }, "S"))
                : null,
            React.createElement("span", { className: "ps-admin-tree__name" },
                React.createElement("span", { className: "ps-admin-tree__text" },
                    row.kind === "package" ? highlightPackageQuery(row.label, query) : row.label),
                row.kind === "package" && row.matchText
                    ? React.createElement("span", { className: "ps-admin-tree__match" },
                        highlightPackageQuery(`${row.matchField} · ${row.matchText}${row.matchExtra ? ` · +${row.matchExtra}` : ""}`, query))
                    : null),
            row.kind === "package" && row.semver
                ? React.createElement("span", { className: "ps-admin-tree__ver" }, row.semver)
                : null);
    };
    const tree = view.settingsTree || [];
    const agentsIndex = tree.findIndex((row) => row.id === "agents");
    const headEnd = agentsIndex >= 0 ? agentsIndex + 1 : 0;
    // Only package groups and package rows scroll. The first section after
    // them (Workers, Message of the day, or any later one) stays outside.
    const nextSection = tree.findIndex((row, index) => index >= headEnd && row.kind !== "group" && row.kind !== "package");
    const tailStart = nextSection >= 0 ? nextSection : tree.length;
    const filtering = query.trim().length > 0;
    const fields = [
        ["all", "All"],
        ["package", "Package"],
        ["agent", "Agent"],
        ["author", "Author"],
        ["contributor", "Contributor"],
    ];
    return React.createElement("nav", { className: "ps-admin-tree" },
        !mobile ? React.createElement("div", { className: "ps-admin-tree__label" }, "Settings") : null,
        !mobile ? tree.slice(0, headEnd).map(renderRow) : null,
        React.createElement("div", { className: "ps-admin-pkg-search" },
            React.createElement("label", { className: "ps-admin-pkg-search__box" },
                React.createElement("span", { className: "ps-admin-pkg-search__kicker" }, "Find"),
                React.createElement("input", {
                    type: "search",
                    value: query,
                    placeholder: "Package, agent, author, contributor",
                    autoComplete: "off",
                    "aria-label": "Find a package",
                    onChange: (event) => controller.setAdminPackageQuery(event.target.value),
                    onKeyDown: (event) => {
                        if (event.key === "Escape") {
                            event.preventDefault();
                            controller.setAdminPackageQuery("");
                        }
                    },
                }),
                query ? React.createElement("button", {
                    type: "button",
                    className: "ps-admin-pkg-search__clear",
                    "aria-label": "Clear search",
                    onClick: () => controller.setAdminPackageQuery(""),
                }, "×") : null),
            React.createElement("div", { className: "ps-admin-pkg-search__fields", role: "group", "aria-label": "Which field to search" },
                fields.map(([id, label]) => React.createElement("button", {
                    key: id,
                    type: "button",
                    className: field === id ? "is-on" : "",
                    "aria-pressed": field === id,
                    onClick: () => controller.setAdminPackageQuery(query, id),
                }, label))),
            React.createElement("div", { className: "ps-admin-pkg-search__meta" },
                React.createElement("b", null, String(packages.visibleCount ?? 0)),
                ` of ${packages.totalCount ?? 0}`)),
        React.createElement("div", { className: "ps-admin-pkg-scroll", role: "region", "aria-label": "Packages" },
            listRows(tree, headEnd, tailStart, renderRow),
            filtering && (packages.visibleCount ?? 0) === 0
                ? React.createElement("div", { className: "ps-admin-tree__hint" }, `No package matches “${query.trim()}”.`)
                : null),
        packages.loading ? React.createElement("div", { className: "ps-admin-tree__hint" }, "Loading packages…") : null,
        packages.error ? React.createElement("div", { className: "ps-admin-tree__hint is-error" }, packages.error) : null,
        !mobile && view.section === "packages" ? React.createElement("button", {
            type: "button",
            className: "ps-admin-tree__add",
            onClick: () => controller.openAdminAddPackage(),
        }, "+ Add package") : null,
        !mobile ? tree.slice(tailStart).map(renderRow) : null);
}

function listRows(tree, headEnd, tailStart, renderRow) {
    return tree.slice(headEnd, tailStart).map(renderRow);
}

function AdminPackageWorkspacePane({ controller, view, layout = null, onLayout = null, mobile = false, previewOnly = false, onFile = null }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const workspace = view.packages?.workspace;
    const paneRef = React.useRef(null);
    // Shared pointer-drag: track from pointerdown, apply via onLayout, end on up.
    const startDrag = React.useCallback((event, apply) => {
        if (!onLayout) return;
        event.preventDefault();
        const startX = event.clientX;
        const startY = event.clientY;
        const startLayout = { ...layout };
        const onMove = (move) => apply(startLayout, move.clientX - startX, move.clientY - startY);
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            document.body.style.cursor = "";
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }, [layout, onLayout]);
    const onWidthDrag = React.useCallback((event) => {
        document.body.style.cursor = "col-resize";
        startDrag(event, (start, dx) => onLayout({ wsWidth: start.wsWidth - dx }));
    }, [startDrag, onLayout]);
    const onSplitDrag = React.useCallback((event) => {
        document.body.style.cursor = "row-resize";
        const height = paneRef.current?.getBoundingClientRect().height || 600;
        startDrag(event, (start, _dx, dy) => onLayout({ treePct: start.treePct + (dy / height) * 100 }));
    }, [startDrag, onLayout]);
    if (!workspace) return null;
    if (mobile) return React.createElement("section", { className: "ps-admin-mobile-files", "aria-label": previewOnly ? "File preview" : "Package files" },
        previewOnly ? React.createElement("div", { className: "ps-admin-ws__preview" },
            workspace.fileLoading ? React.createElement("p", null, "Loading…") : null,
            workspace.fileError ? React.createElement("p", { role: "alert" }, workspace.fileError) : null,
            workspace.file ? workspace.file.isBinary
                ? React.createElement("p", null, `Binary file · ${workspace.file.sizeText}`)
                : React.createElement(AdminWorkspacePreviewBody, { file: workspace.file, theme }) : null)
            : React.createElement(React.Fragment, null,
                React.createElement("h3", null, "Files"),
                workspace.loading ? React.createElement("p", null, "Loading files…") : null,
                workspace.error ? React.createElement("p", { role: "alert" }, workspace.error) : null,
                workspace.treeRows.map(row => React.createElement("button", { key: `${row.type}:${row.path}`, type: "button",
                    className: "ps-mobile-setting-row", style: { paddingLeft: `${12 + (row.depth || 0) * 16}px` },
                    onClick: row.type === "dir" ? () => controller.toggleAdminPackageDir(row.path) : () => onFile(row.path) },
                    React.createElement("span", null, row.type === "dir" ? row.expanded ? "▾ " : "▸ " : "", row.label),
                    React.createElement("small", null, row.sizeText || "›")))));
    return React.createElement("div", {
        className: "ps-admin-ws",
        ref: paneRef,
        style: layout ? { gridTemplateRows: `auto minmax(80px, ${layout.treePct}%) auto minmax(0, 1fr)` } : undefined,
    },
        onLayout
            ? React.createElement("div", {
                className: "ps-admin-ws__vdivider",
                title: "Drag to resize the workspace",
                onPointerDown: onWidthDrag,
            })
            : null,
        React.createElement("div", { className: "ps-admin-ws__head" },
            `Package workspace${workspace.semver ? ` · ${view.packages.selectedName}@${workspace.semver}` : ""}`),
        React.createElement("div", { className: "ps-admin-ws__tree" },
            workspace.loading ? React.createElement("div", { className: "ps-admin-tree__hint" }, "Loading files…") : null,
            workspace.error ? React.createElement("div", { className: "ps-admin-tree__hint is-error" }, workspace.error) : null,
            workspace.treeRows.map((row) => React.createElement("button", {
                key: `${row.type}:${row.path}`,
                type: "button",
                style: { paddingLeft: `${8 + (row.depth || 0) * 16}px` },
                className: `ps-admin-ws__row is-${row.type}${row.selected ? " is-selected" : ""}`,
                onClick: row.type === "dir"
                    ? () => controller.toggleAdminPackageDir(row.path)
                    : () => controller.selectAdminPackageFile(row.path),
            },
                React.createElement("span", { className: "ps-admin-ws__caret" },
                    row.type === "dir" ? (row.expanded ? "▾" : "▸") : ""),
                React.createElement("span", { className: "ps-admin-ws__name" }, row.label),
                row.sizeText ? React.createElement("span", { className: "ps-admin-ws__size" }, row.sizeText) : null))),
        React.createElement("div", {
            className: `ps-admin-ws__preview-head${onLayout ? " is-resizable" : ""}`,
            title: onLayout ? "Drag to resize file list vs preview" : undefined,
            onPointerDown: onLayout ? onSplitDrag : undefined,
        },
            workspace.selectedPath ? `Preview · ${workspace.selectedPath}` : "Preview"),
        React.createElement("div", { className: "ps-admin-ws__preview" },
            workspace.fileLoading ? React.createElement("div", { className: "ps-admin-tree__hint" }, "Loading…") : null,
            workspace.fileError ? React.createElement("div", { className: "ps-admin-tree__hint is-error" }, workspace.fileError) : null,
            workspace.file
                ? (workspace.file.isBinary
                    ? React.createElement("div", { className: "ps-admin-tree__hint" }, `Binary file · ${workspace.file.sizeText}`)
                    : React.createElement(AdminWorkspacePreviewBody, { file: workspace.file, theme }))
                : null));
}

/** Split leading `--- … ---` frontmatter off a markdown document. */
function splitFrontmatter(text) {
    const match = /^---\n([\s\S]*?)\n---\n?/.exec(text || "");
    if (!match) return { meta: null, body: text || "" };
    const rows = match[1].split("\n")
        .map((line) => /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line))
        .filter(Boolean)
        .map(([, key, value]) => ({ key, value }));
    // Only claim it as frontmatter when it parses as simple key: value
    // metadata; anything else stays part of the document verbatim.
    if (rows.length === 0) return { meta: null, body: text || "" };
    return { meta: rows, body: (text || "").slice(match[0].length) };
}

/**
 * Content-aware package-file preview: markdown renders as a document
 * (frontmatter as a meta strip), JSON pretty-prints, code highlights.
 * the host keeps its plain-text preview — this is portal presentation only.
 */
function AdminWorkspacePreviewBody({ file, theme }) {
    const language = file.language || "text";
    const truncatedNote = file.truncated
        ? React.createElement("div", { className: "ps-admin-tree__hint" }, "… truncated preview")
        : null;
    if (language === "markdown") {
        const { meta, body } = splitFrontmatter(file.text || "");
        return React.createElement("div", { className: "ps-admin-ws__doc" },
            meta
                ? React.createElement("div", { className: "ps-admin-ws__frontmatter" },
                    meta.map((row) => React.createElement("div", { key: row.key, className: "ps-admin-ws__fm-row" },
                        React.createElement("span", { className: "ps-admin-ws__fm-key" }, row.key),
                        React.createElement("span", { className: "ps-admin-ws__fm-val" }, row.value))))
                : null,
            React.createElement(MarkdownPreviewContent, { content: body, theme }),
            truncatedNote);
    }
    if (language === "json") {
        let pretty = file.text || "";
        if (!file.truncated) {
            // Re-indent only complete documents; a truncated tail would
            // just throw and fall back to the raw text anyway.
            try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch { /* show as-is */ }
        }
        return React.createElement("div", { className: "ps-admin-ws__doc" },
            React.createElement("pre", { className: "ps-admin-ws__code lang-json" },
                React.createElement("code", null, renderHighlightedCode(pretty, "json", theme))),
            truncatedNote);
    }
    return React.createElement("div", { className: "ps-admin-ws__doc" },
        React.createElement("pre", { className: `ps-admin-ws__code lang-${language}` },
            React.createElement("code", null, renderHighlightedCode(file.text || "", language, theme))),
        truncatedNote);
}

function adminDefaultModel(defaultView) {
    return defaultView?.configured?.model || "";
}

function AdminDefaultSelect({ label, hint, value, choices, disabled, emptyLabel, onChange, onClear = null, keepConfigured = true }) {
    const id = `admin-default-${React.useId().replace(/:/g, "")}`;
    return React.createElement("div", { className: "ps-admin-provider-default" },
        React.createElement("label", { className: "ps-admin-detail__label", htmlFor: id }, label),
        React.createElement("div", { className: "ps-admin-provider-default__control" },
            React.createElement("select", {
                id,
                className: "ps-budget-input",
                value,
                disabled,
                "aria-label": label,
                onChange: (event) => onChange(event.target.value),
            },
            React.createElement("option", { value: "" }, emptyLabel),
            keepConfigured && value && !choices.some((choice) => choice.qualifiedName === value)
                ? React.createElement("option", { value }, `${value} (currently configured; no longer eligible)`)
                : null,
            choices.map((choice) => React.createElement("option", {
                key: choice.qualifiedName,
                value: choice.qualifiedName,
            }, `${choice.provider} · ${choice.model}`))),
            onClear ? React.createElement("button", {
                type: "button", className: "ps-mini-button", disabled: disabled || !value,
                "aria-label": `Clear ${label}`, onClick: onClear,
            }, "Clear") : null),
        hint ? React.createElement("span", { className: "ps-admin-console__hint" }, hint) : null);
}

function AdminProviderRows({ providers, isAdmin, personal, busy, onSystemUse, onUpdate, onDelete }) {
    if (!providers.length) {
        return React.createElement("p", { className: "ps-admin-console__hint" },
            personal ? "No personal providers yet." : "No shared providers are configured.");
    }
    return React.createElement("div", { className: "ps-admin-provider-list" },
        providers.map((provider) => React.createElement("div", {
            key: provider.name,
            className: "ps-admin-provider-row",
        },
        React.createElement("div", { className: "ps-admin-provider-row__identity" },
            // Truncates when the row is tight (see the CSS), so the full name
            // has to be recoverable on hover.
            React.createElement("strong", { title: provider.name }, provider.name),
            React.createElement("span", { className: `ps-scope-badge is-${provider.class === "shared" ? "shared" : "user"}` }, provider.class),
            provider.isMyDefault ? React.createElement("span", { className: "ps-scope-badge is-off" }, "my default") : null,
            provider.isClusterDefault ? React.createElement("span", { className: "ps-scope-badge is-off" }, "cluster default") : null,
            provider.isSystemDefault ? React.createElement("span", { className: "ps-scope-badge is-off" }, "system default") : null),
        React.createElement("div", { className: "ps-admin-provider-row__actions" },
            personal && isAdmin ? React.createElement("label", { className: "ps-admin-console__system-toggle" },
                React.createElement("input", {
                    type: "checkbox",
                    checked: provider.systemUseEnabled,
                    disabled: busy,
                    onChange: (event) => onSystemUse(provider.name, event.target.checked),
                }),
                "Allow system sessions") : null,
            // Personal: the owner rotates their own key. Shared: an admin
            // rotates the cluster's. A shared provider had no way to rotate at
            // all, so an expired cluster key meant delete-and-recreate — which
            // drops the cluster-default flag, the allowance, any hold, the
            // system-use routing and the usage history, i.e. everything this
            // feature exists to preserve.
            // A workload-identity provider has no stored key: the worker
            // authenticates as itself, and the server refuses the update.
            (personal || isAdmin) && !provider.usesWorkloadIdentity ? React.createElement("button", {
                type: "button",
                className: "ps-mini-button",
                // Several providers means several identical "Update Key"
                // buttons to a screen reader. The trash below already names
                // its row.
                "aria-label": `Update key for ${provider.name}`,
                title: `Update key for ${provider.name}`,
                disabled: busy,
                onClick: () => onUpdate(provider),
            }, "Update key") : null,
            React.createElement(IconButton, {
                icon: React.createElement(TrashGlyph),
                label: `Delete ${provider.name}`,
                className: "ps-mini-button is-danger",
                disabled: busy,
                onClick: () => onDelete(provider),
            })))));
}

export function AdminModelProvidersSection({ controller, view, onAddPersonal, onAddShared, onUpdatePersonal, sheetOpen = false, mobile = false }) {
    const providers = view.modelProviders || {};
    const pending = Boolean(providers.mutation?.pending);
    const decisionConfigured = adminDefaultModel(providers.clusterDecisionDefault);
    const decisionChoices = providers.decisionChoices || [];
    const staleDecisionDefault = Boolean(decisionConfigured
        && !decisionChoices.some((choice) => choice.qualifiedName === decisionConfigured));
    const systemConfigured = adminDefaultModel(providers.systemSessionDefault);
    const [systemDraft, setSystemDraft] = React.useState(systemConfigured);
    const [restartDisposition, setRestartDisposition] = React.useState("");
    const [restartResult, setRestartResult] = React.useState(null);

    React.useEffect(() => {
        setSystemDraft(systemConfigured);
    }, [systemConfigured]);

    const choiceFor = (choices, qualifiedName) => choices.find((choice) => choice.qualifiedName === qualifiedName) || null;
    const setDefault = (scope, choices, qualifiedName) => {
        void controller.setAdminModelDefault(scope, choiceFor(choices, qualifiedName));
    };
    const deleteProvider = (provider) => {
        if (!window.confirm(providerDeleteConfirmText(provider.name))) return;
        void controller.deleteAdminProvider(provider.name, { shared: provider.class === "shared" });
    };
    const applySystemDefault = async () => {
        setRestartResult(null);
        const outcome = await controller.setAdminSystemModelDefault(
            choiceFor(providers.systemChoices || [], systemDraft),
            { restartDisposition: restartDisposition || null },
        );
        if (outcome?.ok) setRestartResult(outcome.result?.restart || { requested: false });
    };
    const inheritingAgents = (providers.systemAgentRoutes || []).filter((route) => !route.override);
    const sharedPage = providers.page === "shared" && view.isAdmin;

    const pageHeader = React.createElement("div", { className: "ps-admin-provider-heading" },
        React.createElement("h3", null, "Model Providers"),
        React.createElement(IconButton, {
            icon: "↻",
            label: "Refresh model providers",
            className: "ps-mini-button",
            disabled: providers.loading,
            onClick: () => controller.refreshAdminModelProviders(),
        }));

    const myPage = React.createElement(React.Fragment, null,
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement("div", { className: "ps-admin-provider-block__head" },
                React.createElement("h4", null, "My Providers"),
                React.createElement("button", {
                    type: "button", className: "ps-primary-button",
                    onClick: onAddPersonal, disabled: pending,
                }, "Add provider")),
            React.createElement(AdminProviderRows, {
                providers: providers.myProviders || [], isAdmin: view.isAdmin, personal: true, busy: pending,
                onSystemUse: (name, enabled) => controller.setAdminProviderSystemUse(name, enabled),
                onUpdate: onUpdatePersonal,
                onDelete: deleteProvider,
            })),
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement(AdminDefaultSelect, {
                label: "My Session Default",
                hint: `Effective: ${providers.mySessionDefault?.effective?.model || "none"}.`,
                value: adminDefaultModel(providers.mySessionDefault),
                choices: providers.userChoices || [],
                disabled: pending,
                emptyLabel: "Use cluster default",
                onChange: (value) => setDefault("user", providers.userChoices || [], value),
            })));

    const sharedProvidersPage = React.createElement(React.Fragment, null,
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement("div", { className: "ps-admin-provider-block__head" },
                React.createElement("h4", null, "Shared Providers"),
                React.createElement("button", {
                    type: "button", className: "ps-primary-button",
                    onClick: onAddShared, disabled: pending,
                }, "Add provider")),
            React.createElement(AdminProviderRows, {
                providers: providers.sharedProviders || [], isAdmin: true, personal: false, busy: pending,
                onSystemUse: () => {}, onDelete: deleteProvider,
                // The same handler as the personal rows: it reads
                // provider.class and opens the sheet in shared mode. 0.5.47
                // showed the button on shared rows without wiring this, so
                // the click threw "onUpdate is not a function" and nothing
                // opened.
                onUpdate: onUpdatePersonal,
            })),
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement(AdminDefaultSelect, {
                label: "Cluster Session Default",
                hint: `Effective: ${providers.clusterSessionDefault?.effective?.model || "none"}.`,
                value: adminDefaultModel(providers.clusterSessionDefault),
                choices: providers.clusterChoices || [],
                disabled: pending,
                emptyLabel: "Use first shared provider",
                onChange: (value) => setDefault("cluster", providers.clusterChoices || [], value),
            })),
        decisionChoices.length > 0 || decisionConfigured ? React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement(AdminDefaultSelect, {
                label: "Cluster Decision Default",
                hint: staleDecisionDefault
                    ? `Configured: ${decisionConfigured} is no longer eligible. Choose an eligible model or clear this setting.`
                    : providers.clusterDecisionDefault?.error
                        || (providers.clusterDecisionDefault?.effective?.model
                            ? `Effective: ${providers.clusterDecisionDefault.effective.model}. This model enables Decision nodes.`
                            : "Not configured. Decision nodes stay unavailable until an eligible default is selected."),
                value: decisionConfigured,
                choices: decisionChoices,
                disabled: pending,
                keepConfigured: true,
                emptyLabel: "No Cluster Decision Default",
                onChange: (value) => setDefault("cluster_decision", decisionChoices, value),
                onClear: () => setDefault("cluster_decision", decisionChoices, ""),
            })) : null,
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement("h4", null, "System Session Default"),
            React.createElement(AdminDefaultSelect, {
                label: "Model",
                hint: "Shared and system-enabled personal providers.",
                value: systemDraft,
                choices: providers.systemChoices || [],
                disabled: pending,
                emptyLabel: "Use first eligible provider",
                onChange: setSystemDraft,
            }),
            React.createElement("div", { className: "ps-admin-detail__label" }, "Existing system sessions"),
            React.createElement(Segmented, {
                value: restartDisposition,
                onChange: setRestartDisposition,
                label: "Existing system sessions",
                options: [
                    { value: "", label: "Future only" },
                    { value: "complete", label: "Complete & restart" },
                    { value: "terminate", label: "Terminate & restart" },
                    { value: "hard_delete", label: "Hard delete & restart" },
                ],
            }),
            React.createElement("div", { className: "ps-admin-provider-apply" },
                React.createElement("p", { className: "ps-admin-console__hint" },
                    `${inheritingAgents.length} agent${inheritingAgents.length === 1 ? "" : "s"} inherit this default.`),
                React.createElement("button", {
                    type: "button", className: "ps-primary-button", disabled: pending, onClick: applySystemDefault,
                }, pending && providers.mutation?.pending === "systemDefault" ? "Applying…" : "Apply")),
            restartResult?.requested ? React.createElement("p", { className: "ps-admin-console__status" },
                `${restartResult.restarted}/${restartResult.affected} restarted${restartResult.failures?.length ? ` · ${restartResult.failures.length} failed` : ""}.`) : null),
        React.createElement("div", { className: "ps-admin-provider-block" },
            React.createElement("h4", null, "System Agent Overrides"),
            (providers.systemAgentRoutes || []).length === 0
                ? React.createElement("p", { className: "ps-admin-console__hint" }, "No system agents.")
                : React.createElement("div", { className: "ps-admin-override-table" },
                    (providers.systemAgentRoutes || []).map((route) => React.createElement("div", {
                        key: route.agentId, className: "ps-admin-override-row",
                    },
                    React.createElement("div", { className: "ps-admin-override-row__agent" },
                        React.createElement("strong", null, route.title),
                        React.createElement("span", null, route.effectiveModel || "blocked"),
                        React.createElement("small", null, route.override ? "override" : "system default")),
                    React.createElement("select", {
                        className: "ps-budget-input",
                        value: route.override?.model || "",
                        disabled: pending,
                        "aria-label": `Model override for ${route.title}`,
                        onChange: (event) => {
                            const choice = choiceFor(providers.systemChoices || [], event.target.value);
                            if (choice) void controller.setAdminSystemAgentModel(route.agentId, choice);
                            else void controller.clearAdminSystemAgentModel(route.agentId);
                        },
                    },
                    React.createElement("option", { value: "" }, "Inherit system default"),
                    (providers.systemChoices || []).map((choice) => React.createElement("option", {
                        key: choice.qualifiedName, value: choice.qualifiedName,
                    }, `${choice.provider} · ${choice.model}`))))))));

    return React.createElement("section", { className: "ps-admin-detail ps-admin-model-providers" },
        pageHeader,
        mobile && view.isAdmin ? React.createElement(Segmented, { value: sharedPage ? "shared" : "mine",
            label: "Provider scope", onChange: page => controller.setAdminModelProviderPage(page),
            options: [{ value: "mine", label: "My" }, { value: "shared", label: "Shared" }] }) : null,
        // A mutation error belongs to the sheet that raised it while that sheet
        // is up. `providers.error` is different — it is the LOAD failing, which
        // is about the pane itself, so it still shows.
        providers.error || (providers.mutation?.error && !sheetOpen)
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" },
                (!sheetOpen && providers.mutation?.error) || providers.error)
            : null,
        !providers.error && !providers.mutation?.error && providers.mutation?.notice
            ? React.createElement("p", { className: "ps-admin-console__hint", role: "status" }, providers.mutation.notice)
            : null,
        sharedPage ? sharedProvidersPage : myPage);
}

function AdminGhcpSection({ view, draftRef, onBeginEdit, onCancelEdit, onClear, onSubmit, onDraftChange, onRefresh, controller }) {
        return React.createElement("section", { className: "ps-admin-console__section" },
            React.createElement("h3", null, "GitHub Copilot key"),
            view.ghcpKey.storeAsSystem
                ? React.createElement("p", { className: "ps-admin-console__hint" },
                    "System-wide key for platform-managed (ownerless) system ",
                    "sessions — agent tuners, repo cache managers, and other ",
                    "sessions with no owner resolve this key for GitHub Copilot ",
                    "models. Clearing it reverts them to the worker default.")
                : React.createElement("p", { className: "ps-admin-console__hint" },
                    "Per-user override for the GitHub Copilot model provider token. ",
                    "When set, this key is used instead of the worker's env-supplied ",
                    "GITHUB_TOKEN for sessions you own. Clearing the key reverts to ",
                    "the worker default."),
            view.isAdmin && view.systemGhcpKey.supported
                ? React.createElement("label", { className: "ps-admin-console__system-toggle" },
                    React.createElement("input", {
                        type: "checkbox",
                        checked: view.ghcpKey.storeAsSystem,
                        disabled: view.ghcpKey.saving,
                        onChange: (event) => controller.setAdminGhcpKeyStoreAsSystem(event.target.checked),
                    }),
                    "Store as System key")
                : null,
            React.createElement("p", { className: `ps-admin-console__status${view.ghcpKey.error ? " is-error" : ""}` },
                view.ghcpKey.error || view.ghcpKey.statusText),
            view.ghcpKey.editing
                ? React.createElement("form", { className: "ps-admin-console__form", onSubmit },
                    React.createElement("input", {
                        ref: draftRef,
                        type: "password",
                        autoComplete: "off",
                        spellCheck: false,
                        value: view.ghcpKey.draft,
                        disabled: view.ghcpKey.saving,
                        placeholder: "Paste GitHub Copilot key",
                        onChange: onDraftChange,
                    }),
                    React.createElement("div", { className: "ps-admin-console__actions" },
                        React.createElement("button", {
                            type: "submit",
                            className: "ps-primary-button",
                            disabled: view.ghcpKey.saving,
                        }, view.ghcpKey.saving ? "Saving..." : "Save"),
                        React.createElement("button", {
                            type: "button",
                            className: "ps-mini-button",
                            onClick: onCancelEdit,
                            disabled: view.ghcpKey.saving,
                        }, "Cancel")))
                : React.createElement("div", { className: "ps-admin-console__actions" },
                    React.createElement("button", {
                        type: "button",
                        className: "ps-primary-button",
                        onClick: onBeginEdit,
                    }, view.ghcpKey.targetConfigured
                        ? (view.ghcpKey.storeAsSystem ? "Replace System key" : "Replace key")
                        : (view.ghcpKey.storeAsSystem ? "Set System key" : "Set key")),
                    view.ghcpKey.targetConfigured
                        ? React.createElement("button", {
                            type: "button",
                            className: "ps-mini-button",
                            onClick: onClear,
                        }, view.ghcpKey.storeAsSystem ? "Clear System key" : "Clear key")
                        : null,
                    React.createElement("button", {
                        type: "button",
                        className: "ps-mini-button",
                        onClick: onRefresh,
                    }, view.loading ? "Refreshing..." : "Refresh")));
}

export function createWebPilotSwarmController({ transport, mode = "remote", branding = null, docs = null, sentPrompts = null } = {}) {
    clearBrowserPreferenceCache();
    // Rich prose is the right default on a desktop transcript; on a phone the
    // terminal view fits far more per screen and does not reflow wide content.
    // This is only the DEFAULT — a stored profile preference still wins once
    // settings load, so an explicit choice is never overridden.
    const isNarrowViewport = matchesMobileViewport();
    const store = createStore(appReducer, createInitialState({
        mode,
        branding,
        docs,
    }));
    // The browser owns the splash surface. The terminal notice is a later change.
    store.dispatch({ type: "motd/patch", patch: { portalEnabled: true } });
    store.dispatch({ type: "ui/sessionViewDevice", device: isNarrowViewport ? "mobile" : "desktop" });
    // Only the initial device default. A saved value for this device wins
    // when the profile loads, including an explicit mobile opt-out.
    store.dispatch({ type: "ui/touchScale", enabled: isNarrowViewport });
    return new PilotSwarmUiController({ store, transport, sentPrompts });
}

export function PilotSwarmWebApp({ controller, suspended = false, moa = null, viewNavigation = null }) {
    const viewportRef = React.useRef(null);
    const mainGridRef = React.useRef(null);
    const viewport = useMeasuredViewport(viewportRef, suspended);
    const mainGridViewport = useMeasuredViewport(mainGridRef, suspended);
    const workspaceGridRef = React.useRef(null);
    const workspaceGridViewport = useMeasuredViewport(workspaceGridRef, suspended);
    const gridViewport = computeGridViewport(viewport);

    // Publish the real viewport in character cells. Without this the ui-core
    // layout model runs on its 120×40 fallback everywhere in the browser, so
    // width-derived behavior (markdown wrap width, render metrics, the
    // splashMobile width swap) assumed a ~120-column terminal regardless of
    // device — phones kept getting desktop splash art narrower than ~76 cols.
    React.useEffect(() => {
        const publish = () => {
            try {
                const probe = document.createElement("span");
                probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;";
                // Measure with the font real lines render in — an off-context
                // probe can inherit a different size and skew the column count.
                // Longhands, not the `font` shorthand: Safari serializes the
                // shorthand as "" whenever the longhands do not reduce to a
                // canonical form, which silently reverted the probe to its
                // parent's font.
                const sample = document.querySelector(".ps-scroll-panel .ps-line") || document.querySelector(".ps-line");
                if (sample) {
                    const cs = window.getComputedStyle(sample);
                    probe.style.fontFamily = cs.fontFamily;
                    probe.style.fontSize = cs.fontSize;
                    probe.style.fontWeight = cs.fontWeight;
                    probe.style.letterSpacing = cs.letterSpacing;
                }
                probe.textContent = "0".repeat(100);
                (sample?.parentElement || document.body).appendChild(probe);
                const charWidth = (probe.getBoundingClientRect().width / 100) || 8;
                probe.remove();
                // Layout viewport, NOT window.innerWidth: on iOS innerWidth tracks
                // the VISUAL viewport, so a probe taken while pinch-zoomed (or with
                // the keyboard up) publishes a wildly wrong column count and the
                // sequence grid is built for a viewport that doesn't exist.
                const layoutWidth = document.documentElement.clientWidth || window.innerWidth;
                const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
                controller.dispatch({
                    type: "ui/viewport",
                    width: Math.floor(layoutWidth / charWidth),
                    height: Math.floor(layoutHeight / SCROLL_ROW_HEIGHT),
                });
            } catch {
                // A probe crash keeps the last published (or fallback) size;
                // the pane-clamp below self-corrects the inspector regardless.
            }
        };
        publish();
        let timer;
        const onResize = () => { clearTimeout(timer); timer = setTimeout(publish, 150); };
        window.addEventListener("resize", onResize);
        window.addEventListener("orientationchange", onResize);
        const unfonts = onWebFontsLoaded(onResize);
        return () => {
            clearTimeout(timer);
            unfonts();
            window.removeEventListener("resize", onResize);
            window.removeEventListener("orientationchange", onResize);
        };
    }, [controller]);
    // A watched artifact that changed or was deleted drops its cached thumbnail, so the next render reads it again.
    React.useEffect(() => controller.registerArtifactInvalidationListener?.((sid, fname) => evictArtifactThumbCache(sid, fname)), [controller]);
    // The phone's Main layout: split | chat | sessions (cycled by the Main
    // toolbar button). Desktop has real columns and needs no such cycle.
    const [mobileSessionsOpen, setMobileSessionsOpen] = React.useState(false);
    const state = useControllerSelector(controller, (rootState) => ({
        moa: rootState.ui.moa,
        themeId: rootState.ui.themeId,
        touchScale: Boolean(rootState.ui.touchScale),
        chatReading: rootState.ui.chatReading,
        themeSound: rootState.ui.themeSound,
        themeSoundMobile: rootState.ui.themeSoundMobile,
        codeFont: rootState.ui.codeFont,
        sessionDetailCollapsed: Boolean(rootState.ui.sessionDetailCollapsed),
        agentPickerUsage: rootState.ui.agentPickerUsage,
        ownerFilter: rootState.sessions.ownerFilter,
        pinnedIds: rootState.sessions.pinnedIds,
        // Without this the profile-save effect reads undefined and a reorder
        // never persists — the reducer would reorder the list correctly and
        // the placement would vanish on reload.
        manualOrder: rootState.sessions.manualOrder,
        sessionSortMode: rootState.sessions.sortMode,
        sessionUsedAt: rootState.sessions.usedAt,
        // Pass the live Set reference here so shallow-equal sees the same
        // identity across renders (a fresh array would break memoization).
        // Conversion to a sorted array happens inside `normalizeProfileSettings`.
        collapsedSessionIds: rootState.sessions.collapsedIds,
        // Plan 3 (R6): the open Terminated rows, the live Set for the same reason.
        openTerminatedSessionIds: rootState.sessions.openTerminatedIds,
        activeSessionId: workflowHighlightedSessionId(rootState.sessions) || null,
        revealedCreatedSessionId: rootState.ui.revealedCreatedSessionId || null,
        promptRows: getStatePromptRows(rootState),
        rightPaneMode: rootState.ui.rightPaneMode || "panes",
        // The two optional desktop columns, independent of each other.
        canvasOpen: rootState.ui.canvasOpen === true,
        diagnosticsOpen: rootState.ui.diagnosticsOpen === true,
        canvasMaximized: rootState.ui.canvasMaximized === true,
        canvasZen: rootState.ui.canvasZen === true,
        sidePaneTab: normalizeSidePaneTab(rootState.ui.sidePaneTab),
        // Live reference — reducer updates replace the object, so
        // shallow-equal sees changes and the save effect fires.
        canvasPrefs: rootState.canvas?.prefs,
        activeSessionIsGroup: Boolean(rootState.sessions.activeSessionId && rootState.sessions.byId[rootState.sessions.activeSessionId]?.isGroup),
        activeSessionIsWorkflow: activeSessionIsWorkflow(rootState),
        // Live reference, saved with the profile (batch 6, f-03).
        workflowLayouts: rootState.ui.workflowLayouts,
        workflowPanelHeights: rootState.ui.workflowPanelHeights,
        workflowPanelWidths: rootState.ui.workflowPanelWidths,
        paneAdjust: rootState.ui.layout?.paneAdjust ?? 0,
        sessionPaneAdjust: rootState.ui.layout?.sessionPaneAdjust ?? 0,
        portalSessionColumnAdjust: rootState.ui.layout?.portalSessionColumnAdjust ?? 0,
        activityPaneAdjust: rootState.ui.layout?.activityPaneAdjust ?? 0,
        canvasPaneAdjust: rootState.ui.layout?.canvasPaneAdjust ?? 0,
        diagnosticsPaneAdjust: rootState.ui.layout?.diagnosticsPaneAdjust ?? 0,
        diagnosticsSplitAdjust: rootState.ui.layout?.diagnosticsSplitAdjust ?? 0,
        sessionViews: rootState.ui.sessionViews,
        focusRegion: rootState.ui.focusRegion,
        requestedFocusRegion: rootState.ui.requestedFocusRegion,
        inspectorTab: rootState.ui.inspectorTab,
        filesFullscreen: Boolean(rootState.files.fullscreen),
        selectedArtifactId: rootState.files.selectedArtifactId || null,
        artifactPaneOpen: selectArtifactPaneShown(rootState),
        adminVisible: Boolean(rootState.admin?.visible),
        // Providers & Budgets takes the workspace, like the admin console. The
        // reducer keeps the two apart — opening either closes the other — so
        // this only decides which one is drawn.
        budgetOpen: Boolean(rootState.ui?.budgetOpen),
        modalType: rootState.ui.modal?.type,
        motdPreview: Boolean(rootState.motd.preview),
    }), shallowEqualObject);
    const profileSettingsHydratedRef = React.useRef(false);
    const lastProfileSettingsJsonRef = React.useRef(null);
    // Last-known value of the OTHER device class's chat-view slot. The save
    // endpoint replaces the whole settings object, so this is what keeps a
    // desktop save from erasing the phone's preference.
    const otherTouchScaleRef = React.useRef(null);
    // Last-known stored rightPaneMode — the desktop-owned slot a phone must
    // carry through its saves untouched (see profileSettingsFromViewState).
    const desktopRightPaneModeRef = React.useRef(null);
    // Same preservation contract as desktopRightPaneModeRef: a phone must not
    // overwrite the desktop's column toggles with its own (absent) ones.
    const desktopPanesRef = React.useRef(null);
    // Desktop column, preserved across a phone save. There is no phone slot.
    const profileSettingsSaveTimerRef = React.useRef(null);
    const profileSettingsPollTimerRef = React.useRef(null);
    const profileSettingsPollInFlightRef = React.useRef(false);
    const profileSettingsSaveInFlightRef = React.useRef(0);
    const profileSettingsEditRevisionRef = React.useRef(0);
    const appliedProfileSettingsJsonRef = React.useRef(null);
    const defaultProfileSettingsRef = React.useRef(null);
    const [mobilePane, setMobilePane] = React.useState("workspace");
    // The diagnostics view reopens on the tab it was left on.
    const lastDiagnosticsPaneRef = React.useRef("inspector");
    if (mobilePane === "inspector" || mobilePane === "activity") lastDiagnosticsPaneRef.current = mobilePane;
    const mobileDiagnostics = React.useMemo(() => ({
        activityActive: mobilePane === "activity",
        selectActivity: () => setMobilePane("activity"),
        selectInspector: () => setMobilePane("inspector"),
    }), [mobilePane]);

    // Match the CSS and MoA breakpoint. The padded shell is narrower than
    // the browser and otherwise flips to mobile while the header is desktop.
    const mobile = useMediaQuery(MOBILE_MEDIA_QUERY);
    // The phone's view history: which screen is showing (chat, diagnostics and
    // its tab, canvas) is phone-local state, so the history reads and restores
    // it through this bridge. Desktop never registers one.
    const mobilePaneRef = React.useRef(mobilePane);
    const mobilePendingPaneRef = React.useRef(null);
    const mobileCanvasSessionRef = React.useRef(null);
    mobilePaneRef.current = mobilePane;
    React.useEffect(() => {
        if (!mobile) return undefined;
        const bridge = {
            get: () => mobilePaneRef.current,
            set: (pane) => {
                const next = ["workspace", "inspector", "activity", "canvas"].includes(pane) ? pane : "workspace";
                setMobileSessionsOpen(false);
                // History may have just selected another session. The reset
                // that runs on a session change would then put the pane back,
                // so leave it the pane to land on for that session.
                const target = controller.getState().sessions.activeSessionId || null;
                mobilePendingPaneRef.current = target && target !== mobileCanvasSessionRef.current
                    ? { sessionId: target, pane: next }
                    : null;
                if (next === "canvas") setMobileCanvasEverOpened(true);
                setMobilePane(next);
            },
        };
        controller.mobileView = bridge;
        return () => { if (controller.mobileView === bridge) delete controller.mobileView; };
    }, [controller, mobile]);
    const mobileSwipeRef = React.useRef(null);
    useSwipeNavigation(mobileSwipeRef, {
        enabled: Boolean(mobile && viewNavigation && !suspended),
        navigation: viewNavigation,
    });
    // The slide-over belongs to Main on a phone; leaving either closes it.
    React.useEffect(() => {
        if (!mobile || mobilePane !== "workspace") setMobileSessionsOpen(false);
    }, [mobile, mobilePane]);
    const mobileAdminNavigation = useMobileAdminNavigation(controller, mobile, state.adminVisible);
    useMobileAdminOverlay(mobileAdminNavigation, mobile && state.adminVisible, Boolean(state.modalType),
        "modal", () => controller.closeModal());
    useMobileAdminOverlay(mobileAdminNavigation, mobile && state.adminVisible, state.motdPreview,
        // Back closes the preview only. If the preview is already gone, it
        // must not fall through to dismissing today's real message.
        "motd-preview", () => controller.closeMotdPreview());
    const readOnlyChatPane = state.activeSessionIsGroup;
    const effectivePromptRows = readOnlyChatPane ? 0 : state.promptRows;

    useKeyboardShortcuts(controller, mobile, suspended);

    const lastCreatedSessionRef = React.useRef(state.revealedCreatedSessionId);
    React.useEffect(() => {
        if (lastCreatedSessionRef.current === state.revealedCreatedSessionId) return;
        lastCreatedSessionRef.current = state.revealedCreatedSessionId;
        if (!state.revealedCreatedSessionId || state.activeSessionId !== state.revealedCreatedSessionId) return;
        if (mobile) {
            setMobilePane("workspace");
            setMobileSessionsOpen(false);
        }
        // Creation opens the ordinary session workspace, without modifying
        // any of the user's saved Master of Agents panels.
        if (moa?.active) moa.leave();
    }, [state.revealedCreatedSessionId, state.activeSessionId, mobile, moa]);

    // Tell the reducer which device slot of the per-session views this tab
    // owns. Only a desktop applies and records them; a phone keeps its
    // current layout behaviour and just carries the stored views through.
    React.useEffect(() => {
        controller.dispatch({ type: "ui/sessionViewDevice", device: mobile ? "mobile" : "desktop" });
    }, [controller, mobile]);

    // Keyboard takeover (phone): while the on-screen keyboard is up and the
    // composer summoned it, the conversation owns the visual viewport — the
    // portal header, toolbar and session list fold away via a body class and
    // the transcript snaps to newest. The chat pane's own header stays as the
    // context strip (session title · status · model), and tapping anywhere
    // outside the composer dismisses the keyboard and restores everything.
    const keyboardTakeover = useKeyboardTakeover(mobile && mobilePane === "workspace" && !state.adminVisible);
    const prevKeyboardTakeoverRef = React.useRef(keyboardTakeover);
    React.useEffect(() => attachComposerCompositionTracker(), []);
    React.useLayoutEffect(() => {
        if (typeof document === "undefined") return undefined;
        document.body.classList.toggle("ps-kb-takeover", keyboardTakeover);
        const changed = prevKeyboardTakeoverRef.current !== keyboardTakeover;
        prevKeyboardTakeoverRef.current = keyboardTakeover;
        let frame = 0;
        if (changed) {
            requestComposerCaretResync(document.activeElement);
            if (typeof requestAnimationFrame === "function") {
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    requestComposerCaretResync(document.activeElement);
                });
            }
        }
        return () => {
            if (frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
            document.body.classList.remove("ps-kb-takeover");
        };
    }, [keyboardTakeover]);
    React.useEffect(() => {
        if (!keyboardTakeover) return;
        // Typing means replying to the newest message; a transcript left
        // scrolled to last week would have the user typing blind.
        controller.applyPaneVisualScrollOffset?.("chat", 0, { followBottom: true });
    }, [keyboardTakeover, controller]);

    // The agent-driven canvas flip, phone edition. The desktop column follows
    // ui.rightPaneMode by itself; the phone's pane lives in local tab state,
    // so it follows the flip TICK instead (which fires even when the mode was
    // already "canvas" — e.g. a persisted mode with the user on Main).
    const canvasShellView = useControllerSelector(controller, selectCanvasView, shallowEqualObject);
    // "canvas" is a fourth value of mobilePane, alongside workspace, activity
    // and inspector — the canvas is one more thing that can be showing in the
    // content region, not a screen layered over the app.
    const mobileCanvasOpen = mobilePane === "canvas";
    // Which pane the canvas was opened FROM. Toggling it off puts that back —
    // chat, activity or inspector — instead of dropping the user on Main.
    const paneBeforeCanvasRef = React.useRef("workspace");
    // The session the canvas state below belongs to, and a pane the view
    // history asked for in a session it just selected (see the bridge).
    mobileCanvasSessionRef.current = canvasShellView.sessionId || null;
    // Once opened, the canvas stays MOUNTED (hidden) for the rest of the
    // session selection — page state (typed input, scroll, game progress)
    // survives toggling. A session switch remounts fresh via the key below.
    const [mobileCanvasEverOpened, setMobileCanvasEverOpened] = React.useState(false);
    const [desktopCanvasEverOpened, setDesktopCanvasEverOpened] = React.useState(false);
    const paneSessionRef = React.useRef(null);
    React.useEffect(() => {
        const previousSessionId = paneSessionRef.current;
        paneSessionRef.current = canvasShellView.sessionId || null;
        const pending = mobilePendingPaneRef.current;
        mobilePendingPaneRef.current = null;
        setDesktopCanvasEverOpened(false);
        if (pending && pending.sessionId === (canvasShellView.sessionId || null)) {
            // Back or Forward into this session's canvas (or another pane):
            // land there instead of resetting.
            if (pending.pane !== "canvas") paneBeforeCanvasRef.current = pending.pane;
            setMobileCanvasEverOpened(pending.pane === "canvas");
            setMobilePane(pending.pane);
            return;
        }
        // The page just opened its first session: a pane that the person opened before that stays.
        if (!previousSessionId) return;
        setMobilePane((current) => (current === "canvas" ? (paneBeforeCanvasRef.current || "workspace") : current));
        setMobileCanvasEverOpened(false);
    }, [canvasShellView.sessionId]);
    // iOS scroll-chaining: while the canvas is up, a pan that Safari decides
    // is not the iframe's must not scroll the app shell behind it.
    React.useEffect(() => {
        if (typeof document === "undefined") return undefined;
        document.body.classList.toggle("ps-canvas-lock", Boolean(mobile && mobileCanvasOpen));
        return () => document.body.classList.remove("ps-canvas-lock");
    }, [mobile, mobileCanvasOpen]);
    const openMobileCanvas = React.useCallback(() => {
        controller.closeAdminConsole();
        controller.closeBudget();
        if (mobilePane !== "canvas") paneBeforeCanvasRef.current = mobilePane;
        setMobilePane("canvas");
        setMobileCanvasEverOpened(true);
        // Entering by hand un-opts-out, same as the desktop toggle.
        controller.dispatch({ type: "ui/rightPaneMode", mode: "canvas", sessionId: canvasShellView.sessionId });
    }, [controller, mobilePane, canvasShellView.sessionId]);
    const closeMobileCanvas = React.useCallback(() => {
        setMobilePane(paneBeforeCanvasRef.current || "workspace");
        // Mirror the desktop ✕ exactly: a deliberate close is the opt-out
        // gesture — later draws badge the toggle instead of re-covering the
        // transcript, and reopening clears the opt-out.
        controller.dispatch({ type: "ui/rightPaneMode", mode: "panes", sessionId: canvasShellView.sessionId, manual: true });
    }, [controller, canvasShellView.sessionId]);
    React.useLayoutEffect(() => {
        if (mobile && state.adminVisible && mobileCanvasOpen)
            setMobilePane(paneBeforeCanvasRef.current || "workspace");
    }, [mobile, state.adminVisible, mobileCanvasOpen]);
    const canvasFlipSeqRef = React.useRef(canvasShellView.flipSeq);
    React.useEffect(() => {
        if (canvasShellView.flipSeq === canvasFlipSeqRef.current) return;
        canvasFlipSeqRef.current = canvasShellView.flipSeq;
        if (mobile && !state.adminVisible) openMobileCanvas();
    }, [canvasShellView.flipSeq, mobile, state.adminVisible, openMobileCanvas]);
    const toggleMobileCanvas = React.useCallback(() => {
        if (mobileCanvasOpen) { closeMobileCanvas(); return; }
        openMobileCanvas();
    }, [mobileCanvasOpen, closeMobileCanvas, openMobileCanvas]);
    // Workflow Simplified (12): the Workflow pane replaces the session, as the canvas does. The canvas layer shows it while the
    // side pane is on its Workflow tab; the Workflow button opens it there, or closes it when it shows.
    const toggleMobileWorkflow = React.useCallback(() => {
        const onWorkflowTab = shownSidePaneTab(controller.getState()) === WORKFLOW_SIDE_TAB;
        if (mobileCanvasOpen && onWorkflowTab) { closeMobileCanvas(); return; }
        controller.dispatch({ type: "ui/sidePaneTab", tab: WORKFLOW_SIDE_TAB });
        if (!mobileCanvasOpen) openMobileCanvas();
    }, [controller, mobileCanvasOpen, closeMobileCanvas, openMobileCanvas]);
    // A Workflow row picked from the session list brings the Workflow pane up (S4).
    const workflowOpenSeq = useControllerSelector(controller, (s) => Number(s?.ui?.workflowOpenSeq) || 0);
    const workflowOpenSeqRef = React.useRef(workflowOpenSeq);
    React.useEffect(() => {
        if (workflowOpenSeq === workflowOpenSeqRef.current) return;
        workflowOpenSeqRef.current = workflowOpenSeq;
        if (mobile && !state.adminVisible) openMobileCanvas();
    }, [workflowOpenSeq, mobile, state.adminVisible, openMobileCanvas]);
    // OF-S2-4d, review F7: a Workflow panel that opens by itself shows on the phone without the hand-opening path's effects:
    // it does not withdraw the session's canvas opt-out, and it never closes Budget or the admin console (it waits behind them).
    const workflowAutoOpenSeq = useControllerSelector(controller, (s) => Number(s?.ui?.workflowAutoOpenSeq) || 0);
    const budgetOpen = useControllerSelector(controller, (s) => Boolean(s?.ui?.budgetOpen));
    const workflowAutoOpenSeqRef = React.useRef(workflowAutoOpenSeq);
    React.useEffect(() => {
        if (workflowAutoOpenSeq === workflowAutoOpenSeqRef.current) return;
        workflowAutoOpenSeqRef.current = workflowAutoOpenSeq;
        if (!mobile || state.adminVisible || budgetOpen) return;
        if (mobilePane !== "canvas") paneBeforeCanvasRef.current = mobilePane;
        setMobilePane("canvas");
        setMobileCanvasEverOpened(true);
    }, [workflowAutoOpenSeq, mobile, state.adminVisible, budgetOpen, mobilePane]);

    // gridViewport used to be PUBLISHED here via controller.setViewport — a
    // second writer to ui.layout that derived columns from the hard-coded
    // GRID_CELL_WIDTH instead of the rendered font. The two publishers fought
    // (last writer wins), which is how a phone ended up laying out its
    // inspector for a column count no probe ever measured. The font-probe
    // effect is the only publisher now; gridViewport stays local to the
    // desktop pane splitter below.

    React.useEffect(() => {
        let active = true;
        profileSettingsHydratedRef.current = false;
        lastProfileSettingsJsonRef.current = null;
        appliedProfileSettingsJsonRef.current = null;
        defaultProfileSettingsRef.current = buildDefaultProfileSettingsFromState(controller.getState());
        if (profileSettingsSaveTimerRef.current) {
            clearTimeout(profileSettingsSaveTimerRef.current);
            profileSettingsSaveTimerRef.current = null;
        }
        if (profileSettingsPollTimerRef.current) {
            clearInterval(profileSettingsPollTimerRef.current);
            profileSettingsPollTimerRef.current = null;
        }
        profileSettingsPollInFlightRef.current = false;
        profileSettingsSaveInFlightRef.current = 0;

        const transport = controller.transport;
        if (typeof transport?.getCurrentUserProfile !== "function"
            || typeof transport?.setCurrentUserProfileSettings !== "function") {
            profileSettingsHydratedRef.current = true;
            return () => {
                active = false;
            };
        }

        const pollProfileSettings = async () => {
            if (!active || profileSettingsPollInFlightRef.current) return;
            profileSettingsPollInFlightRef.current = true;
            const editRevision = profileSettingsEditRevisionRef.current;
            try {
                const profile = await transport.getCurrentUserProfile();
                if (!active) return;
                // This is the same profile the Admin Console fetches, and it
                // carries isAdmin in every auth mode — including the no-auth
                // stub, where getAuthContext() reports nothing. Seed it into
                // state once, so the toolbar can name itself (Settings vs
                // Admin console) from the first poll instead of after the
                // console has been opened. The console's own refresh still
                // runs and replaces this with the fuller load.
                if (profile && typeof profile.isAdmin === "boolean" && !controller.getState().admin?.profile) {
                    controller.dispatch({ type: "admin/profile/loaded", profile });
                }
                // Recompute the fallback defaults from CURRENT state each poll:
                // the principal is resolved by now (it was likely null at mount),
                // so the "no persisted filter" fallback becomes the correct
                // principal-scoped default (Me+System) instead of {all:true}.
                const remoteNormalized = normalizeProfileSettings(profile?.profileSettings);
                if (typeof remoteNormalized[otherTouchScaleKey()] === "boolean") {
                    otherTouchScaleRef.current = remoteNormalized[otherTouchScaleKey()];
                }
                if (remoteNormalized.rightPaneMode === "canvas" || remoteNormalized.rightPaneMode === "panes") {
                    desktopRightPaneModeRef.current = remoteNormalized.rightPaneMode;
                }
                // Its own check: a profile written by this build carries
                // desktopPanes and need not carry the legacy enum at all.
                if (remoteNormalized.desktopPanes) {
                    desktopPanesRef.current = remoteNormalized.desktopPanes;
                }
                defaultProfileSettingsRef.current = buildDefaultProfileSettingsFromState(
                    controller.getState(), otherTouchScaleRef.current, desktopRightPaneModeRef.current, desktopPanesRef.current,
                );
                // The default workspace is sessions + chat, nothing else. A
                // first visit on a wide desktop used to open the canvas as
                // well; that was withdrawn (2026-08-27) — the canvas and
                // diagnostics open when a person opens them (or an agent
                // draws, see canvas/flip), and a stored choice is honoured.
                const settings = materializeProfileSettings(
                    profile?.profileSettings,
                    defaultProfileSettingsRef.current,
                );
                const settingsJson = JSON.stringify(settings);
                const currentSettingsBeforeApply = profileSettingsFromViewState(
                    profileViewState(controller.getState()), otherTouchScaleRef.current, desktopRightPaneModeRef.current, desktopPanesRef.current,
                );
                const currentSettingsBeforeApplyJson = JSON.stringify(currentSettingsBeforeApply);
                const hasUnpersistedLocalChange = profileSettingsHydratedRef.current
                    && lastProfileSettingsJsonRef.current != null
                    && currentSettingsBeforeApplyJson !== lastProfileSettingsJsonRef.current;
                const hasPendingLocalWrite = editRevision !== profileSettingsEditRevisionRef.current
                    || Boolean(profileSettingsSaveTimerRef.current)
                    || profileSettingsSaveInFlightRef.current
                    || hasUnpersistedLocalChange
                    || controller.getState().ui.moaDirty === true;
                if (!hasPendingLocalWrite && appliedProfileSettingsJsonRef.current !== settingsJson) {
                    controller.dispatch({ type: "profileSettings/apply", settings });
                    appliedProfileSettingsJsonRef.current = settingsJson;
                }

                // First run on this account, on a desktop wide enough to hold
                // it: open the canvas. A workspace that opens as chat alone
                // hides the thing most sessions are FOR, and the canvas needs
                // real width to be worth showing — below the breakpoint chat
                // alone is the better default.
                //
                // Once only, and only when nothing is stored. An explicit
                // choice, including closing it, is a stored preference from
                // then on and is never second-guessed. Not live-responsive
                // either: narrowing the window does not close a canvas the
                // user opened on purpose.
                // remoteNormalized, NOT `settings`: the merged object always
                // carries desktopPanes because the defaults are synthesized
                // from current state, so it can never say "unset" and the
                // default below would never fire.

                // lastProfileSettingsJson is what the SAVE effect diffs against
                // to decide whether anything needs writing. Refreshing it on
                // every poll made the poll adopt UNSAVED local state as if it
                // had been persisted: the save effect then saw no difference,
                // wrote nothing, and the next reload restored the older stored
                // value. That is how a fresh selection could take effect on
                // screen and still be lost on reload.
                //
                // So only re-baseline when this poll actually applied remote
                // settings, or on first hydration (where local state IS the
                // remote state by definition and there is nothing to lose).
                if (!profileSettingsHydratedRef.current || !hasPendingLocalWrite) {
                    const currentSettings = profileSettingsFromViewState(
                        profileViewState(controller.getState()), otherTouchScaleRef.current, desktopRightPaneModeRef.current, desktopPanesRef.current,
                    );
                    lastProfileSettingsJsonRef.current = JSON.stringify(currentSettings);
                }
                try { window.localStorage.removeItem("ps-chat-reading"); } catch { /* private mode */ }
                profileSettingsHydratedRef.current = true;
            } catch {
                if (!active) return;
                profileSettingsHydratedRef.current = true;
            } finally {
                profileSettingsPollInFlightRef.current = false;
            }
        };

        pollProfileSettings().catch(() => {});
        profileSettingsPollTimerRef.current = setInterval(() => {
            pollProfileSettings().catch(() => {});
        }, PROFILE_SETTINGS_POLL_MS);

        return () => {
            active = false;
            if (profileSettingsSaveTimerRef.current) {
                clearTimeout(profileSettingsSaveTimerRef.current);
                profileSettingsSaveTimerRef.current = null;
            }
            if (profileSettingsPollTimerRef.current) {
                clearInterval(profileSettingsPollTimerRef.current);
                profileSettingsPollTimerRef.current = null;
            }
            profileSettingsPollInFlightRef.current = false;
        };
    }, [controller]);

    React.useEffect(() => {
        if (!profileSettingsHydratedRef.current) return undefined;
        const settings = profileSettingsFromViewState(state, otherTouchScaleRef.current, desktopRightPaneModeRef.current, desktopPanesRef.current);
        const settingsJson = JSON.stringify(settings);
        if (lastProfileSettingsJsonRef.current === settingsJson) return undefined;
        lastProfileSettingsJsonRef.current = settingsJson;
        profileSettingsEditRevisionRef.current += 1;
        if (profileSettingsSaveTimerRef.current) {
            clearTimeout(profileSettingsSaveTimerRef.current);
        }
        profileSettingsSaveTimerRef.current = setTimeout(() => {
            profileSettingsSaveTimerRef.current = null;
            profileSettingsSaveInFlightRef.current += 1;
            const moaRevision = controller.getState().ui.moaRevision;
            controller.dispatch({ type: "ui/moaSaveStatus", status: "saving" });
            saveProfileSettings(controller, settings)
                .then(() => controller.dispatch({ type: "ui/moaSaveStatus", status: "saved", revision: moaRevision }))
                .catch(() => {
                    lastProfileSettingsJsonRef.current = null;
                    controller.dispatch({ type: "ui/moaSaveStatus", status: "error" });
                })
                .finally(() => {
                    profileSettingsSaveInFlightRef.current = Math.max(0, profileSettingsSaveInFlightRef.current - 1);
                });
        }, 400);
        return undefined;
    }, [controller, state.moa, state.activeSessionId, state.activityPaneAdjust, state.agentPickerUsage, state.canvasOpen, state.canvasPaneAdjust, state.canvasPrefs, state.canvasZen, state.sidePaneTab, state.collapsedSessionIds, state.openTerminatedSessionIds, state.diagnosticsOpen, state.diagnosticsPaneAdjust, state.diagnosticsSplitAdjust, state.ownerFilter, state.paneAdjust, state.manualOrder, state.sessionSortMode, state.sessionUsedAt, state.pinnedIds, state.portalSessionColumnAdjust, state.rightPaneMode, state.sessionDetailCollapsed, state.sessionPaneAdjust, state.sessionViews, state.themeId, state.touchScale, state.chatReading, state.themeSound, state.themeSoundMobile, state.codeFont, state.workflowLayouts, state.workflowPanelHeights, state.workflowPanelWidths]);

    React.useEffect(() => {
        applyDocumentTheme(state.themeId, state.codeFont);
        applyTouchScale(state.touchScale);
    }, [state.themeId, state.touchScale, state.codeFont]);

    // The theme's ambient sound, if it has one and the person turned sounds on.
    // Each device class has its own setting: crossing the phone breakpoint
    // switches to the other one, so shrinking a desktop window to phone width
    // follows the phone's choice.
    const [narrowViewport, setNarrowViewport] = React.useState(isNarrowViewport);
    React.useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
        const query = window.matchMedia(MOBILE_MEDIA_QUERY);
        const onChange = () => setNarrowViewport(query.matches);
        query.addEventListener?.("change", onChange);
        return () => query.removeEventListener?.("change", onChange);
    }, []);
    React.useEffect(() => {
        const theme = getTheme(state.themeId);
        const setting = (narrowViewport ? state.themeSoundMobile : state.themeSound) || {};
        themeSoundPlayer().update({
            sound: theme?.sound || null,
            enabled: setting.on === true,
            volume: (Number(setting.volume) || 0) / 100,
        });
    }, [state.themeId, state.themeSound, state.themeSoundMobile, narrowViewport]);
    React.useEffect(() => () => themeSoundPlayer().update({ enabled: false }), []);
    // Action cues, for a theme that has them: a tick on any enabled button or
    // tab (Send has its own), and a chime when the open session's turn ends.
    React.useEffect(() => {
        if (typeof document === "undefined") return undefined;
        const onClick = (event) => {
            const target = event.target instanceof Element
                ? event.target.closest("button, [role='button'], [role='tab'], [role='switch'], summary, select")
                : null;
            if (!target || target.disabled || target.getAttribute("aria-disabled") === "true") return;
            if (target.closest(".ps-send-button")) return;
            themeSoundPlayer().cue("tick");
        };
        document.addEventListener("click", onClick, true);
        return () => document.removeEventListener("click", onClick, true);
    }, []);
    const activeTurn = useControllerSelector(controller, (rootState) => {
        const id = rootState.sessions.activeSessionId || null;
        return { id, running: (rootState.sessions.byId[id]?.status || "") === "running" };
    }, shallowEqualObject);
    const lastTurnRef = React.useRef(activeTurn);
    React.useEffect(() => {
        const last = lastTurnRef.current;
        lastTurnRef.current = activeTurn;
        if (last.id && last.id === activeTurn.id && last.running && !activeTurn.running) themeSoundPlayer().cue("done");
    }, [activeTurn]);

    React.useEffect(() => {
        const reading = state.chatReading;
        if (!reading || typeof document === "undefined") return;
        if (Number.isFinite(reading.width)) {
            document.documentElement.style.setProperty("--ps-reading-width", `${reading.width}px`);
        } else {
            document.documentElement.style.removeProperty("--ps-reading-width");
        }
        document.documentElement.style.setProperty("--ps-reading-pad", reading.align === "left" ? `${reading.pad || 0}px` : "0px");
    }, [state.chatReading]);

    // Follow focus only on an actual TRANSITION, never on the first run.
    //
    // The default focus is "sessions", but the mobile layout has no sessions
    // region, so normalizeFocusRegion rewrites it to order[0] — the inspector.
    // Syncing that initial value made a plain page load open the inspector on
    // its default (sequence) tab instead of the chat. A real focus change, e.g.
    // tapping the mobile nav, still switches panes.
    const lastFocusRef = React.useRef(null);
    React.useEffect(() => {
        const previous = lastFocusRef.current;
        lastFocusRef.current = state.focusRegion;
        if (previous === null) return;
        if (previous === state.focusRegion) return;
        // Follow focus ONLY into the two panes that are nothing but focus
        // targets. Mapping chat/sessions/prompt back to Main fought the
        // toolbar: the sessions-only layout's list reclaims focus, which
        // bounced the user out of Inspector the instant they tapped it.
        // Returning to Main is the Main button's job now.
        //
        // Gate on the RAW request, not the normalized region: on a phone a
        // workspace region (sessions/chat) normalizes to inspector, so the
        // Main button's own setFocus("chat") would otherwise land here as an
        // "inspector" focus and yank the user into diagnostics the instant
        // they asked for the workspace. Only a focus the caller genuinely
        // aimed at inspector/activity switches the pane.
        const requested = state.requestedFocusRegion;
        if (mobile
            && (state.focusRegion === "inspector" || state.focusRegion === "activity")
            && (requested === "inspector" || requested === "activity")) {
            setMobilePane(state.focusRegion);
        }
    }, [mobile, state.focusRegion, state.requestedFocusRegion]);

    React.useEffect(() => {
        const visibleTabs = getVisibleInspectorTabs(controller);
        if (!visibleTabs.includes(state.inspectorTab) && visibleTabs.length > 0) {
            controller.selectInspectorTab(visibleTabs[0]).catch(() => {});
        }
    }, [controller, state.inspectorTab]);

    const layout = React.useMemo(
        () => computeLegacyLayout(gridViewport, state.paneAdjust, effectivePromptRows, state.sessionPaneAdjust, state.activityPaneAdjust),
        [gridViewport, state.activityPaneAdjust, state.paneAdjust, effectivePromptRows, state.sessionPaneAdjust],
    );
    const filesFullscreenActive = state.filesFullscreen && state.inspectorTab === "files";
    // Preview detaches into the activity slot only while the Files tab is open
    // AND something is selected — otherwise Activity keeps the slot. Fullscreen
    // is excluded because it already shows the preview alone.
    const artifactPreviewDetached = state.inspectorTab === "files"
        && Boolean(state.selectedArtifactId)
        && !filesFullscreenActive;

    // The takeover pane only makes sense on desktop; the phone has its own
    // full-viewport overlay and no column to take over.
    const artifactPaneActive = !mobile
        && state.artifactPaneOpen
        && Boolean(state.selectedArtifactId)
        && !filesFullscreenActive;

    // Canvas mode claims the column beneath the reader: the reader still takes
    // precedence while open, and its ✕ leaves rightPaneMode untouched — so
    // closing a preview returns to the canvas, restore-what-was-displaced.
    const canvasModeActive = !mobile
        && state.canvasOpen
        && !filesFullscreenActive;
    // sessionId is a dep ON PURPOSE, not just canvasModeActive. The reset
    // effect above wipes the gate whenever the session settles or switches —
    // and on a cold load the settings poll applies canvasOpen BEFORE the
    // sessions list has loaded, so activeSessionId lands in a LATER commit.
    // Keyed on canvasModeActive alone this never re-fired (the flag had not
    // changed), the gate stayed false, and a canvas that was open by stored
    // preference or by the wide-screen default simply never rendered.
    // Effects run in declaration order, so within one commit the reset runs
    // first and this one wins: active canvas => mounted canvas, always.
    React.useEffect(() => {
        if (canvasModeActive) setDesktopCanvasEverOpened(true);
    }, [canvasModeActive, canvasShellView.sessionId]);

    // Diagnostics — Inspector + Activity as one column, beside the canvas
    // rather than instead of it. The artifact reader still takes the whole
    // right side while it is open, as it always did.
    const diagnosticsActive = !mobile
        && state.diagnosticsOpen
        && !filesFullscreenActive
        && !artifactPaneActive
        // Zen is chat + canvas only; diagnostics keeps its stored toggle and
        // returns when zen ends. A Workflow shown in the middle has no zen.
        && !(state.canvasZen && state.canvasOpen && !state.activeSessionIsWorkflow);
    // Whether the right side of the workspace exists at all. Both columns off
    // is the default: sessions and chat, nothing else. An absent column takes
    // no width and grows no resizer — off means gone, not collapsed.
    const rightSideActive = artifactPaneActive || canvasModeActive || diagnosticsActive;

    // In the STORE, not local state: the header owns the way out (the rev
    // strip is promoted up there while full screen), and every other toolbar
    // button has to be able to drop it before doing its own job.
    //
    // A Workflow shown in the middle (its session is the active one) has
    // neither full screen nor zen: while one is, both read as off and it shows
    // in the normal layout. The stored flags are untouched, so a session brings
    // them back as the person left them. The Workflow tab in the right block
    // has both, as the canvas does, on the same flags: switching between the
    // two keeps the mode.
    const canvasMaximized = state.canvasMaximized && canvasModeActive && !state.activeSessionIsWorkflow;
    // Zen: chat rail + canvas workbench. Diagnostics steps aside but keeps
    // its stored toggle; the session list hides entirely.
    const zenActive = state.canvasZen && canvasModeActive && !artifactPaneActive && !state.activeSessionIsWorkflow;
    const zenRailPx = Math.max(260, Math.min(720,
        Number(state.canvasPrefs?.[state.activeSessionId]?.zenRailPx) || PORTAL_ZEN_RAIL_DEFAULT_PX));
    // Escape steps down one rung: full screen -> zen -> normal workspace.
    React.useEffect(() => {
        if (suspended || (!canvasMaximized && !zenActive)) return undefined;
        const onKey = (e) => {
            if (e.key !== "Escape") return;
            // Something nearer used the key (an editor's find box, a rename,
            // a dialog in the Workspace tab), or the person is typing: Escape
            // steps down one thing only.
            if (e.defaultPrevented) return;
            const target = e.target;
            if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
            controller.dispatch(canvasMaximized
                ? { type: "ui/canvasMaximized", on: false }
                : { type: "ui/canvasZen", on: false });
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [controller, canvasMaximized, zenActive, suspended]);

    // The right block is exactly as wide as the columns in it. Pixels, not a
    // share of the window: when a column closes, its pixels go to chat and
    // sessions — never to the surviving column. That is the whole model.
    const canvasColPx = Math.max(0, PORTAL_CANVAS_COL_DEFAULT_PX + (Number(state.canvasPaneAdjust) || 0));
    const diagColPx = Math.max(0, PORTAL_DIAG_COL_DEFAULT_PX + (Number(state.diagnosticsPaneAdjust) || 0));
    const rightSidePx = (canvasModeActive ? canvasColPx : 0)
        + (canvasModeActive && diagnosticsActive ? 1 : 0) // the hairline seam
        + (diagnosticsActive ? diagColPx : 0);

    // Closing hands the column back — or collapses it again, if the user had
    // already resized it away before opening the pane. Both cases live in the
    // controller so the decision is testable without a DOM.
    const closeArtifactPane = React.useCallback(() => {
        controller.closeArtifactPane().catch(() => {});
    }, [controller]);
    // The reader can take the whole workspace, as the canvas can. Closing the
    // reader drops it, so the next one opens in its column again.
    const [artifactFullScreen, setArtifactFullScreen] = React.useState(false);
    React.useEffect(() => { if (!artifactPaneActive) setArtifactFullScreen(false); }, [artifactPaneActive]);
    const artifactMaximized = artifactPaneActive && artifactFullScreen;
    const toggleArtifactFullScreen = React.useCallback(() => setArtifactFullScreen((on) => !on), []);
    React.useEffect(() => {
        if (suspended || !artifactMaximized) return undefined;
        const onKey = (e) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            const target = e.target;
            if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
            setArtifactFullScreen(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [artifactMaximized, suspended]);

    const estimatedMainGridWidth = Math.max(0, (viewport.width || 0) * 0.68);
    const measuredMainGridWidth = mainGridViewport.width || estimatedMainGridWidth;
    const measuredWorkspaceWidth = workspaceGridViewport.width
        || (measuredMainGridWidth + (rightSideActive ? PORTAL_SESSION_CHAT_DIVIDER_PX + rightSidePx : 0));
    const sessionColumnWidth = portalSessionColumnWidth(measuredMainGridWidth, state.portalSessionColumnAdjust, measuredWorkspaceWidth);
    const sessionColumnMode = zenActive ? "hidden" : portalSessionColumnMode(sessionColumnWidth);
    const sessionColumnBase = portalSessionColumnBounds(measuredMainGridWidth, measuredWorkspaceWidth).baseWidth;
    // What the main grid must keep beside the right block: the list at its
    // width, plus the 32px the list track's own clamp (below) leaves beside
    // chat's floor.
    const sessionColumnReservePx = (sessionColumnMode === "hidden"
        ? 0
        : Math.max(0, Math.round(sessionColumnBase + (Number(state.portalSessionColumnAdjust) || 0))) + 32)
        + PORTAL_MIN_CHAT_COLUMN_PX;
    // With no side column the main grid IS the workspace, so the list's share
    // is plain CSS and needs no measurement. Pixels from a measurement land a
    // frame after the first paint; that late width change made chat re-pin
    // itself to the bottom under a reader who had just scrolled up. Only with
    // a canvas, reader or diagnostics column open does the share come from the
    // (measured) workspace, so the list keeps its width beside the column.
    const sessionColumnAdjustPx = Number(state.portalSessionColumnAdjust) || 0;
    const sessionColumnPreferred = rightSideActive
        ? `${Math.round(sessionColumnBase + sessionColumnAdjustPx)}px`
        : `calc((100% - ${PORTAL_SESSION_CHAT_DIVIDER_PX + PORTAL_WORKSPACE_GAP_PX * 2}px) * ${PORTAL_SESSION_COLUMN_RATIO} + ${sessionColumnAdjustPx}px)`;
    const sessionColumnTrack = sessionColumnMode === "hidden"
        ? "0px"
        : `clamp(0px, ${sessionColumnPreferred}, max(0px, calc(100% - ${PORTAL_MIN_CHAT_COLUMN_PX}px - 32px)))`;

    const desktopWorkspace = React.createElement("div", {
        ref: workspaceGridRef,
        className: `ps-workspace-grid${rightSideActive ? "" : " is-right-hidden"}`,
        // What the right block's cap keeps beside it (the grid template below), for the seams' room (measureRightBlock).
        "data-right-reserve": rightSideActive && !zenActive && !artifactPaneActive ? String(sessionColumnReservePx) : undefined,
        style: {
            // With both optional columns off there is no right side and no
            // resizer for one: chat takes the whole width. Leaving a 0fr track
            // and its 16px resizer behind would put a drag handle against the
            // window edge that reveals nothing.
            //
            // With the canvas up the right track gets a pixel FLOOR. The fr
            // ratio comes from computeLegacyLayout, which was tuned when the
            // right column only ever held the inspector/activity split — it
            // left the canvas around 200px, too narrow to read a page in.
            // Capped at 55% so the floor can never crush chat on a narrow
            // window; below that the user drags, or closes a column.
            gridTemplateColumns: artifactPaneActive
                ? `minmax(0, ${layout.leftWidth}fr) var(--ps-resizer-track, 16px) minmax(0, ${layout.rightWidth}fr)`
                : (zenActive
                    // Zen: chat is a rail, the canvas is the workbench. The
                    // rail width is remembered for THIS session only.
                    ? `${zenRailPx}px var(--ps-resizer-track, 16px) minmax(0, 1fr)`
                    : (rightSideActive
                        // The right block gets its pixels until CHAT is at its
                        // floor — not "60% of the window". With canvas and
                        // diagnostics both open, a 60% cap bound early (a
                        // 640px canvas + 320px diagnostics is 60% of a
                        // 1600px window), and past it a drag on the chat
                        // seam could not widen the block: the canvas kept its
                        // fixed pixels and the diagnostics column, the flex
                        // one, gave them up — so the chat↔canvas seam moved
                        // the canvas↔diagnostics seam instead.
                        //
                        // The block also stops short of the session list. A
                        // canvas width is remembered per session, and some are
                        // wider than the window can give; the list used to
                        // pay for them, so flipping to such a session squeezed
                        // it, even to nothing. Now the canvas shows narrower
                        // (its remembered width is kept) and the list holds.
                        ? `minmax(0, 1fr) var(--ps-resizer-track, 16px) min(${rightSidePx}px, max(0px, calc(100% - var(--ps-resizer-track, 16px) - ${sessionColumnReservePx}px)))`
                        : "minmax(0, 1fr)")),
        },
    },
    React.createElement("div", {
        ref: mainGridRef,
        className: `ps-workspace-main-grid is-session-${sessionColumnMode}`,
        style: {
            gridTemplateColumns: `${sessionColumnTrack} var(--ps-resizer-track, 16px) minmax(${PORTAL_MIN_CHAT_COLUMN_PX}px, 1fr)`,
        },
    },
    sessionColumnMode !== "hidden" ? React.createElement("div", {
        className: "ps-workspace-pane-slot",
        style: { gridColumn: "1" },
    },
        React.createElement(SessionPane, { controller, structuredRows: true })) : null,
    React.createElement("div", {
        style: {
            gridColumn: "2",
            minWidth: 0,
            display: "flex",
        },
    },
        React.createElement(SessionColumnResizeHandle, { controller, portalSessionColumnAdjust: state.portalSessionColumnAdjust })),
    React.createElement("div", {
        className: "ps-workspace-pane-slot",
        style: { gridColumn: "3" },
    },
        // Zen makes chat a narrow rail beside the canvas: the reading column
        // and its inset are for a wide chat, so the rail ignores them.
        React.createElement(ChatPane, { controller, readingColumn: !zenActive }))),
    rightSideActive
        ? (artifactPaneActive
            ? React.createElement(ColumnResizeHandle, { controller, paneAdjust: state.paneAdjust })
            : (zenActive
                ? React.createElement(ZenRailResizeHandle, { controller, sessionId: state.activeSessionId, railPx: zenRailPx })
                : React.createElement(ChatRightResizeHandle, {
                    controller,
                    target: canvasModeActive ? "canvas" : "diagnostics",
                    adjust: canvasModeActive ? state.canvasPaneAdjust : state.diagnosticsPaneAdjust,
                })))
        : null,
    // The right side of the workspace: canvas and diagnostics, side by side
    // and independent. Either, both, or neither.
    //
    // A flex ROW rather than more grid tracks. The outer grid's third track is
    // still sized against chat by the handle above, so that drag keeps meaning
    // exactly what it always meant: chat versus everything to its right.
    //
    // DOM order is the visual order: canvas, then diagnostics. Diagnostics is
    // always rightmost, whether or not the canvas is up.
    //
    // The artifact reader still takes the WHOLE right side while it is open —
    // canvas, inspector and activity all step aside — which is why
    // diagnosticsActive already excludes it.
    React.createElement("div", { className: `ps-workspace-column-host is-split${canvasMaximized || artifactMaximized ? " has-maximized" : ""}` },
    artifactPaneActive
        ? React.createElement("div", { className: `ps-workspace-column is-artifact ps-artifact-layer${artifactMaximized ? " is-maximized" : ""}` },
            React.createElement(ArtifactTakeoverPane, {
                controller,
                onClose: closeArtifactPane,
                maximized: artifactMaximized,
                onToggleMaximized: toggleArtifactFullScreen,
            }))
        : null,
    // The canvas keeps its DOCUMENT alive across toggles: once opened for this
    // session it stays mounted in a hidden layer — unmounting destroys typed
    // input, scroll position, and any running page. Session switches remount
    // fresh via the key. It is FIRST in the DOM so it sits left of
    // diagnostics; while hidden it is display:none and takes no width.
    desktopCanvasEverOpened
        ? React.createElement("div", {
            key: `canvas:${state.activeSessionId || ""}`,
            className: `ps-workspace-column is-artifact ps-canvas-layer${canvasModeActive && !artifactPaneActive ? "" : " is-hidden"}${canvasMaximized && canvasModeActive && !artifactPaneActive ? " is-maximized" : ""}`,
            // Sharing the right side: canvas takes a fixed slice and
            // diagnostics absorbs the rest, so the handle between them moves
            // one number. Alone, or full screen, it simply fills its box.
            style: canvasModeActive && !artifactPaneActive && diagnosticsActive && !canvasMaximized
                ? { flex: `0 0 ${canvasColPx}px`, minWidth: 0 }
                : undefined,
            ...(canvasModeActive && !artifactPaneActive ? {} : { inert: true, "aria-hidden": "true" }),
        },
            React.createElement(CanvasPane, {
                controller,
                visible: canvasModeActive && !artifactPaneActive,
                maximized: canvasMaximized,
            }))
        : null,
    // Only when BOTH are up. With one column the outer chat/right handle is
    // already the only split there is, and a second handle would resize
    // nothing.
    canvasModeActive && diagnosticsActive
        ? React.createElement(CanvasDiagnosticsResizeHandle, { controller, canvasPaneAdjust: state.canvasPaneAdjust, diagnosticsPaneAdjust: state.diagnosticsPaneAdjust })
        : null,
    // Diagnostics: yesterday's inspector-over-activity column, unchanged
    // inside, now behind its own toggle and rightmost.
    diagnosticsActive
        ? React.createElement("div", {
            className: "ps-workspace-column",
            style: {
                // Continuous PIXEL split, minmax-clamped so neither pane can
                // be dragged away or collapse behind your back. The old
                // `${rows}fr` template rode the host's row-quantized layout —
                // ~20px notches and threshold-triggered collapse flips.
                // minmax(0,...): either pane may be dragged fully shut and
                // pulled back open with the same seam. The handle clamps the
                // adjust to the column's real height at drag time, so the bar
                // tracks the pointer 1:1 instead of detaching at a floor.
                gridTemplateRows: `minmax(0px, calc(50% + ${Math.round(Number(state.diagnosticsSplitAdjust) || 0)}px)) var(--ps-resizer-track, 16px) minmax(0px, 1fr)`,
                ...(canvasModeActive ? { flex: "1 1 0%", minWidth: 0 } : null),
            },
        },
            React.createElement("div", {
                className: "ps-workspace-pane-slot",
                style: { gridRow: "1" },
            },
                React.createElement(InspectorPane, { controller, mobile: false })),
            React.createElement("div", {
                style: { gridRow: "2", minHeight: 0, display: "flex", flexDirection: "column" },
            },
                React.createElement(DiagnosticsSplitResizeHandle, { controller, splitAdjust: state.diagnosticsSplitAdjust })),
            React.createElement("div", {
                className: "ps-workspace-pane-slot",
                style: { gridRow: "3" },
            },
                // The artifact preview takes over the activity slot while an
                // artifact is selected, so it inherits the row resizer and can
                // be sized freely. It yields back to Activity the moment the
                // selection clears.
                artifactPreviewDetached
                    ? React.createElement(FilesPane, { controller, focused: false, previewOnly: true })
                    : React.createElement(ActivityPane, { controller })))
        : null));
    const fullscreenWorkspace = React.createElement("div", { className: "ps-workspace-full" },
        React.createElement(InspectorPane, { controller, mobile: false }));

    let mobileContent = null;
    // Mobile gets the overlay below instead of an in-pane fullscreen view; the
    // workspace keeps rendering underneath so backing out restores it intact.
    if (filesFullscreenActive && !mobile) mobileContent = React.createElement("div", { className: "ps-mobile-pane-fill" },
        React.createElement(InspectorPane, { controller, mobile: true }));
    // Node Map is the one inspector tab whose detail lives in ANOTHER pane: the
    // Activity pane doubles as worker details, and on desktop it sits directly
    // below the inspector, which is what the "details fill the pane below" hint
    // means. On a phone Activity is a separate bottom tab, so tapping a node
    // filled a pane you could not see. Stack them here instead — the node list
    // scrolls, the details sit under it.
    else if (mobilePane === "inspector") mobileContent = React.createElement(MobileDiagnosticsContext.Provider, { value: mobileDiagnostics },
        (state.inspectorTab === "nodes")
            ? React.createElement("div", { className: "ps-mobile-pane-fill ps-mobile-node-split" },
                React.createElement(InspectorPane, { controller, mobile: true }),
                React.createElement(ActivityPane, { controller, panelClassName: "ps-mobile-node-detail" }))
            : React.createElement("div", { className: "ps-mobile-pane-fill" },
                React.createElement(InspectorPane, { controller, mobile: true })));
    // Activity is a tab of the diagnostics view: the same tab row on top, the
    // session's activity below.
    else if (mobilePane === "activity") mobileContent = React.createElement(MobileDiagnosticsContext.Provider, { value: mobileDiagnostics },
        React.createElement("div", { className: "ps-mobile-pane-fill" },
            React.createElement(ActivityPane, {
                controller,
                forceActivity: true,
                topContent: React.createElement(InspectorTabs, { activeTab: state.inspectorTab, controller }),
            })));
    // The canvas fills the whole region, so there is nothing to render under
    // it — the layer below is a SIBLING of this content and covers it. Drawing
    // a pane here would only be invisible work.
    else if (mobilePane === "canvas") mobileContent = null;
    else mobileContent = React.createElement(MobileWorkspace, {
        controller, onEnterZen: moa?.openMobileZen,
        sessionsOpen: mobileSessionsOpen, onCloseSessions: () => setMobileSessionsOpen(false),
    });

    // The phone's canvas layer: a sibling of the content region's pane, NOT a
    // child of any pane. That is deliberate — panes mount and unmount as the
    // toolbar switches between Main, Activity and Inspector, and the canvas
    // frame has to survive all of it. Only a session change (which rekeys it)
    // or a reload may take a running page down.
    const mobileCanvasLayer = mobile && mobileCanvasEverOpened
        ? React.createElement(MobileCanvasLayer, {
            key: `canvas:${canvasShellView.sessionId || ""}`,
            controller,
            visible: mobileCanvasOpen,
        })
        : null;

    const mobileArtifactOverlayActive = mobile
        && filesFullscreenActive
        && !state.adminVisible;

    if (suspended) return React.createElement(ControllerContext.Provider, { value: controller },
        React.createElement(Toolbar, { controller, mobile: false, moa, viewNavigation }),
        !moa?.active && mobileArtifactOverlayActive
            ? React.createElement(MobileArtifactOverlay, { controller })
            : null,
        React.createElement(ModalLayer, { controller }),
        React.createElement(MotdOverlay, { controller, mobile }));
    return React.createElement(ControllerContext.Provider, { value: controller },
        React.createElement("div", { ref: viewportRef, className: "ps-web-shell" },
        // The phone's toolbar carries its NAVIGATION (the session list, the
        // diagnostics cycle and the canvas), so it renders on every pane —
        // hiding it anywhere would trap the user with no way back.
        React.createElement(Toolbar, {
            controller, moa, viewNavigation,
            mobile,
            canvasPaneOpen: mobileCanvasOpen,
            onToggleCanvasPane: toggleMobileCanvas,
            onToggleWorkflowPane: toggleMobileWorkflow,
            mobilePane,
            mobileDiagnosticsPane: lastDiagnosticsPaneRef.current,
            mobileSessionsOpen: mobileSessionsOpen && mobilePane === "workspace" && !state.budgetOpen && !state.adminVisible,
            onToggleMobileSessions: () => {
                // From any other surface (canvas, diagnostics, budget), the
                // list button goes to Main and opens the list there.
                const onMain = mobilePane === "workspace" && !state.budgetOpen && !state.adminVisible;
                if (!onMain) {
                    controller.closeBudget();
                    controller.closeAdminConsole();
                    setMobilePane("workspace");
                    setMobileSessionsOpen(true);
                    return;
                }
                setMobileSessionsOpen((open) => !open);
            },
            onSelectMobilePane: (paneId, focus) => {
                setMobileSessionsOpen(false);
                // The budget surface REPLACES the workspace, so a pane the
                // phone switches to would render behind it and the tap would
                // look dead. Picking a pane puts it away. Already closed, the
                // reducer returns the same state and nothing re-renders.
                controller.closeBudget();
                controller.closeAdminConsole();
                setMobilePane(paneId);
                if (focus) controller.setFocus(focus);
            },
        }),
        React.createElement("div", { className: "ps-workspace", ref: mobileSwipeRef },
            state.adminVisible
                ? React.createElement(AdminConsolePanel, { controller, mobile, navigation: mobileAdminNavigation })
                : state.budgetOpen
                    ? React.createElement(ProviderBudgetView, { controller, IconButton, manageIcon: React.createElement(ManageGlyph) })
                    : (filesFullscreenActive && !mobile
                        ? fullscreenWorkspace
                        : (mobile ? mobileContent : desktopWorkspace)),
            mobileCanvasLayer),
        mobileArtifactOverlayActive
            ? React.createElement(MobileArtifactOverlay, { controller })
            : null,
        React.createElement(ModalLayer, { controller }),
        React.createElement(MotdOverlay, { controller, mobile })));
}

// Browser hosts may compose these existing surfaces with isolated controllers.
export { SessionHeaderStatus, ChatPane, CanvasFrame, SessionPane, SessionRowContent, SessionDetailBox, SessionComposer, ScopedModalLayer, ControllerContext,
    SessionModifyModal, CanvasShareDialog };
