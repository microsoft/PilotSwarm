import React from "react";
import { TOOLS_SANDBOX_FEATURE } from "pilotswarm/ui-core";

const h = React.createElement;
const onOff = enabled => enabled ? "On" : "Off";
const validRevision = value => typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
    && BigInt(value) <= 9223372036854775807n;
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
// Same text as the SDK's FEATURE_ALWAYS_ON_NOTICE; the server row's notice wins when present.
const ALWAYS_ON_NOTICE = "This switch is now always on and may be removed in a future release.";

/** Missing diagnostics are unknown, including telemetry redacted by older servers. */
export function featureWorkerStatus(flag, workers = [], now = Date.now()) {
    const reports = workers.map(worker => {
        const age = now - new Date(worker.updatedAt).getTime();
        const state = worker.state?.["feature-flags"];
        const recent = Number.isFinite(age) && age >= -5_000 && age < 90_000;
        const eligible = worker.phase === "ready" && recent;
        const validState = isRecord(state) && state.protocolVersion === 1
            && typeof state.initialized === "boolean" && Array.isArray(state.supportedKeys)
            && state.supportedKeys.every(key => typeof key === "string") && isRecord(state.appliedRevisions);
        let delivery = "unknown";
        if (eligible && validState && validRevision(flag.revision)) {
            if (!state.supportedKeys.includes(flag.featureKey)) delivery = "unsupported";
            else if (!state.initialized) delivery = "loading";
            else if (validRevision(state.appliedRevisions[flag.featureKey])) {
                delivery = BigInt(state.appliedRevisions[flag.featureKey]) >= BigInt(flag.revision) ? "updated" : "pending";
            }
        }
        const capability = eligible && validState && ["sync", "off"].includes(state.nativeCapability)
            ? state.nativeCapability : "unknown";
        const sdkOverride = eligible && validState && ["v1", "v2"].includes(state.copilotSdkOverride)
            ? state.copilotSdkOverride : null;
        return { workerNodeId: worker.workerNodeId, phase: worker.phase, recent, eligible, delivery, capability, sdkOverride,
            revision: validState && validRevision(state.appliedRevisions[flag.featureKey]) ? state.appliedRevisions[flag.featureKey] : null,
            refreshError: eligible && validState && (state.hasRefreshError === true || typeof state.lastError === "string" && state.lastError.length > 0) };
    });
    const eligible = reports.filter(report => report.eligible);
    return { reports, eligible: eligible.length,
        updated: eligible.filter(report => report.delivery === "updated").length,
        unknown: eligible.filter(report => report.delivery === "unknown").length,
        unsupported: eligible.filter(report => report.delivery === "unsupported").length,
        capable: eligible.filter(report => report.capability === "sync").length,
        incapable: eligible.filter(report => report.capability === "off").length,
        capabilityUnknown: eligible.filter(report => report.capability === "unknown").length,
        sdkForcedV1: eligible.filter(report => report.sdkOverride === "v1").length,
        sdkForcedV2: eligible.filter(report => report.sdkOverride === "v2").length,
        refreshErrors: eligible.filter(report => report.refreshError).length,
        stale: reports.filter(report => !report.recent && report.phase !== "draining").length,
        draining: reports.filter(report => report.phase === "draining").length,
        other: reports.filter(report => report.recent && !report.eligible && report.phase !== "draining").length };
}

/** copilot.sdk_v2 only: a worker override beats this setting on that worker. */
export function copilotSdkOverrideText(flag, status) {
    if (flag.featureKey !== "copilot.sdk_v2" || !status.eligible) return null;
    const parts = [];
    if (status.sdkForcedV1) parts.push(`${status.sdkForcedV1} of ${status.eligible} reporting workers always use Copilot SDK 1`);
    if (status.sdkForcedV2) parts.push(`${status.sdkForcedV2} of ${status.eligible} reporting workers always use Copilot SDK 2`);
    return parts.length ? `${parts.join("; ")}. The worker setting overrides this switch there.` : null;
}

function deliveryText(status, workersError) {
    if (workersError || !status.eligible || status.unknown === status.eligible) return "Settings delivery: status unavailable";
    return `Settings delivery: ${status.updated} of ${status.eligible} reporting workers updated.${status.unknown ? ` Status unavailable for ${status.unknown}.` : ""}${status.unsupported ? ` ${status.unsupported} do not support this feature.` : ""}${status.refreshErrors ? ` ${status.refreshErrors} reported a refresh problem.` : ""}`;
}

function clusterSummary(enabled, allowPersonal) {
    return `${onOff(enabled)} ${allowPersonal ? "by default. Users can choose On or Off." : "for everyone. Personal settings do not apply."}`;
}

function RadioChoices({ legend, name, value, options, disabled, onChange }) {
    return h("fieldset", { className: "ps-feature-choice-group", disabled },
        h("legend", null, legend),
        h("div", { className: "ps-feature-choices" }, options.map(option => h("label", {
            className: `ps-feature-choice${value === option.value ? " is-selected" : ""}`, key: option.value,
        }, h("input", { type: "radio", name, value: option.value, checked: value === option.value,
            onChange: () => onChange(option.value) }), h("span", null, option.label)))));
}

/**
 * A code-owned always-on flag (server row field alwaysOn): a checked, disabled
 * switch and the notice. No cluster or personal settings, drafts or delivery
 * status: stored settings do not apply and changes are refused.
 */
export function AlwaysOnFeatureFlagRow({ flag, mobile = false }) {
    const id = React.useId();
    const notice = `Always on. ${typeof flag.notice === "string" && flag.notice ? flag.notice : ALWAYS_ON_NOTICE}`;
    const toggle = h("input", { type: "checkbox", role: "switch", checked: true, disabled: true, readOnly: true,
        "aria-describedby": `${id}-notice`, "aria-label": `${flag.displayName}: always on` });
    return h("section", { className: "ps-feature-flag is-always-on", "data-feature-key": flag.featureKey,
        "data-always-on": "true", "aria-labelledby": `${id}-title` },
        mobile
            ? h("label", { className: "ps-mobile-setting-row" },
                h("span", null, h("strong", { id: `${id}-title` }, flag.displayName), h("small", null, flag.description)), toggle)
            : [h("div", { className: "ps-feature-flag-heading", key: "heading" }, h("h3", { id: `${id}-title` }, flag.displayName),
                h("label", { className: "ps-feature-always-on-switch" }, toggle, h("span", null, "On"))),
            h("p", { className: "ps-feature-description", key: "description" }, flag.description)],
        h("p", { className: "ps-feature-explanation ps-feature-always-on", id: `${id}-notice`, role: "note" }, notice),
        mobile ? null : h("details", { className: "ps-feature-details" }, h("summary", null, "Technical details"),
            h("p", null, h("code", null, flag.featureKey))));
}

function FeatureFlagRow({ flag, mode, busy, saving, controller, workers, workersError, isAdmin, userName, mobile = false }) {
    const id = React.useId();
    const draft = controller.getFeatureDraft?.(flag.featureKey);
    const dirty = draft !== undefined;
    const conflict = dirty && (draft.needsReview || draft.expectedRevision !== flag.revision);
    const conflictNeedsRefresh = conflict && draft.needsReview && draft.expectedRevision === flag.revision;
    const storedEnabled = flag.cluster?.enabled ?? flag.defaultEnabled;
    const storedOverride = flag.cluster?.allowUserOverride ?? flag.defaultAllowUserOverride;
    const locked = mode !== "cluster" && !storedOverride;
    const savedChoice = flag.user ? String(flag.user.enabled) : "inherit";
    const choice = dirty ? draft.values === null ? "inherit" : String(draft.values.enabled) : savedChoice;
    const clusterDraft = dirty ? draft.values ?? { enabled: flag.defaultEnabled, allowUserOverride: flag.defaultAllowUserOverride }
        : { enabled: storedEnabled, allowUserOverride: storedOverride };
    const target = mode === "mine" ? "you" : userName;
    const futureTarget = mode === "mine" ? "Your" : `${userName}’s`;
    const savedValue = mode === "cluster" ? `${onOff(storedEnabled)} ${storedOverride ? "by default" : "for everyone"}`
        : `${onOff(flag.effective)} for ${target}`;
    const reason = mode === "cluster" ? storedOverride ? "Users can choose On or Off." : "Personal settings do not apply."
        : locked ? "Required by the cluster." : flag.user ? mode === "mine" ? "Using your choice." : "Using the saved personal choice." : "Following the cluster setting.";
    const status = featureWorkerStatus(flag, workers);
    const editDisabled = busy || !flag.supported;
    let preview = null;
    if (dirty) {
        if (mode === "cluster") preview = `${draft.values === null ? "Restore the default policy. " : ""}${clusterSummary(clusterDraft.enabled, clusterDraft.allowUserOverride)}${!storedOverride && clusterDraft.allowUserOverride ? " Previously saved personal choices will apply again." : ""}`;
        else if (locked) preview = `${futureTarget} future preference will ${choice === "inherit" ? "follow the cluster setting" : `be ${onOff(choice === "true")}`}. ${onOff(storedEnabled)} still applies while the cluster requires it.`;
        else preview = `${onOff(choice === "inherit" ? storedEnabled : choice === "true")} for ${target}. ${choice === "inherit" ? "Following the cluster setting." : "Using the personal choice."}`;
    }
    if (mobile) return h("section", { className: "ps-feature-flag", "aria-labelledby": `${id}-title` },
        h("label", { className: "ps-mobile-setting-row" },
            h("span", null, h("strong", { id: `${id}-title` }, flag.displayName), h("small", null, flag.description)),
            h("input", { type: "checkbox", role: "switch",
                checked: mode === "cluster" ? Boolean(clusterDraft.enabled) : choice === "inherit" ? Boolean(storedEnabled) : choice === "true",
                disabled: !isAdmin || editDisabled,
                onChange: event => {
                    const checked = event.target.checked;
                    if (mode === "cluster") return controller.setFeatureDraft(flag.featureKey, { ...clusterDraft, enabled: checked });
                    // A switch has no "follow the cluster" position. Toggling back to
                    // the saved state drops the draft instead of saving a personal
                    // override that only looks the same.
                    const backToSaved = savedChoice === "inherit" ? checked === Boolean(storedEnabled) : String(checked) === savedChoice;
                    if (backToSaved) return controller.discardFeatureDraft(flag.featureKey);
                    return controller.setFeatureDraft(flag.featureKey, { enabled: checked });
                } })),
        h("p", { className: "ps-feature-explanation" }, `${savedValue}. ${reason}${!isAdmin ? " Read only on a phone." : ""}`),
        dirty ? h("p", { role: "status" }, preview) : null,
        conflict ? h("p", { role: "status" }, "Settings changed since this edit began. Refresh and review before saving.") : null,
        isAdmin ? h("div", { className: "ps-feature-actions" },
            h("button", { type: "button", className: "ps-mini-button", disabled: editDisabled || !dirty || conflict,
                onClick: () => controller.saveFeatureDraft(flag.featureKey) }, saving && dirty ? "Saving…" : "Save changes"),
            h("button", { type: "button", className: "ps-mini-button", disabled: busy || !dirty,
                onClick: () => controller.discardFeatureDraft(flag.featureKey) }, "Discard changes"),
            conflict ? h("button", { type: "button", className: "ps-mini-button", disabled: busy || conflictNeedsRefresh,
                onClick: () => controller.reviewFeatureDraft(flag.featureKey) }, "Review latest settings") : null) : null);
    return h("section", { className: "ps-feature-flag", "data-feature-key": flag.featureKey, "aria-labelledby": `${id}-title` },
        h("div", { className: "ps-feature-flag-heading" }, h("h3", { id: `${id}-title` }, flag.displayName),
            dirty ? h("span", { className: "ps-feature-unsaved" }, "Unsaved changes") : null),
        h("p", { className: "ps-feature-description" }, flag.description),
        h("div", { className: "ps-feature-saved" },
            h("span", { className: "ps-feature-label" }, "Saved setting"),
            h("strong", { className: `ps-feature-value${(mode === "cluster" ? storedEnabled : flag.effective) ? " is-on" : ""}` }, savedValue),
            h("p", { className: "ps-feature-explanation" }, reason),
            mode !== "cluster" ? h("p", { className: "ps-feature-context" }, `Cluster setting: ${onOff(storedEnabled)}. Personal settings ${storedOverride ? "allowed" : "not allowed"}.`) : null,
            locked ? h("p", { className: "ps-feature-retained" }, `Saved future preference: ${savedChoice === "inherit" ? "Use cluster setting" : onOff(flag.user.enabled)}. This will apply if personal settings are allowed again.`) : null),
        !flag.supported ? h("p", { role: "status" }, "This server does not support changing this feature.") : null,
        h("div", { className: "ps-feature-editor" }, mode === "cluster" ? [
            h(RadioChoices, { key: "enabled", legend: "Cluster setting", name: `${id}-cluster`, value: String(clusterDraft.enabled), disabled: editDisabled,
                options: [{ value: "false", label: "Off" }, { value: "true", label: "On" }],
                onChange: value => controller.setFeatureDraft(flag.featureKey, { ...clusterDraft, enabled: value === "true" }) }),
            h(RadioChoices, { key: "override", legend: "Personal settings", name: `${id}-override`, value: String(clusterDraft.allowUserOverride), disabled: editDisabled,
                options: [{ value: "true", label: "Allowed" }, { value: "false", label: "Not allowed" }],
                onChange: value => controller.setFeatureDraft(flag.featureKey, { ...clusterDraft, allowUserOverride: value === "true" }) }),
        ] : h(RadioChoices, { legend: locked ? "Preference for when personal settings are allowed" : mode === "mine" ? "Your choice" : `${userName}’s choice`,
            name: `${id}-user`, value: choice, disabled: editDisabled,
            options: [{ value: "inherit", label: `Use cluster setting (currently ${onOff(storedEnabled)})` },
                { value: "true", label: mode === "mine" ? "On for me" : "On for this user" },
                { value: "false", label: mode === "mine" ? "Off for me" : "Off for this user" }],
            onChange: value => controller.setFeatureDraft(flag.featureKey, value === "inherit" ? null : { enabled: value === "true" }) })),
        dirty ? h("div", { className: "ps-feature-preview", role: "status" }, h("strong", null, "After saving: "), preview) : null,
        conflict ? h("p", { className: "ps-feature-conflict", role: "status" }, conflictNeedsRefresh
            ? "Settings changed since this edit began. Refresh settings to load the latest saved value."
            : "Settings changed since this edit began. Review the saved setting and your proposed change before saving.") : null,
        h("div", { className: "ps-feature-actions" },
            h("button", { type: "button", className: "ps-mini-button ps-feature-save", disabled: editDisabled || !dirty || conflict,
                onClick: () => controller.saveFeatureDraft(flag.featureKey) }, saving && dirty ? "Saving…" : locked ? "Save future preference" : "Save changes"),
            h("button", { type: "button", className: "ps-mini-button", disabled: busy || !dirty,
                onClick: () => controller.discardFeatureDraft(flag.featureKey) }, "Discard changes"),
            conflict ? h("button", { type: "button", className: "ps-mini-button", disabled: busy || conflictNeedsRefresh,
                onClick: () => controller.reviewFeatureDraft(flag.featureKey) }, "Review latest settings") : null),
        isAdmin ? h("p", { className: "ps-feature-delivery", role: "status" }, deliveryText(status, workersError)) : null,
        copilotSdkOverrideText(flag, status) ? h("p", { className: "ps-feature-delivery ps-feature-override", role: "status" }, copilotSdkOverrideText(flag, status)) : null,
        h("details", { className: "ps-feature-details" }, h("summary", null, "Technical details"),
            h("p", null, h("code", null, flag.featureKey), ` · Saved revision ${flag.revision}`),
            h("p", null, "Workers normally check for settings changes within 20 seconds. Settings delivery does not confirm that each session has refreshed its tools."),
            isAdmin && (status.stale || status.draining || status.other) ? h("p", null, `Excluded from current delivery counts: ${status.stale} stale or undated reports; ${status.draining} draining workers; ${status.other} other worker reports.`) : null,
            isAdmin ? h("ul", { className: "ps-feature-worker-list" }, status.reports.map(report => h("li", { key: report.workerNodeId },
                `${report.workerNodeId}: ${report.eligible ? ({ updated: "settings received", pending: "waiting for latest settings", loading: "loading settings", unsupported: "feature unsupported", unknown: "status unavailable" })[report.delivery] : report.phase === "draining" ? "draining; excluded" : !report.recent ? "stale or undated report; status unavailable" : "not reporting ready; excluded"}${report.eligible && report.revision ? `; revision ${report.revision}` : ""}${report.refreshError ? "; settings refresh problem" : ""}`))) : null,
            mode === "cluster" ? h("div", { className: "ps-feature-defaults" },
                h("p", null, `Default policy: ${clusterSummary(flag.defaultEnabled, flag.defaultAllowUserOverride)}`),
                h("button", { type: "button", className: "ps-mini-button", disabled: editDisabled || !flag.cluster,
                    onClick: () => controller.setFeatureDraft(flag.featureKey, null) }, "Preview default policy"),
                h("p", { className: "ps-feature-explanation" }, "Preview stages removal of the cluster override. Save changes to use the code-defined defaults; personal choices are kept.")) : null));
}

export function FeatureFlagsPanel({ controller, features = {}, isAdmin, workers = [], workersError = null, mobile = false, hasSandboxProvider = false }) {
    const mode = features.mode || "mine";
    const [userQuery, setUserQuery] = React.useState(features.userQuery || "");
    const user = features.users?.find(entry => entry.userId === features.userId);
    const userName = user?.displayName || user?.email || user?.subject || (features.userId ? `user ${features.userId}` : "this user");
    const busy = features.saving || features.loading;
    return h("section", { className: "ps-feature-flags-panel", "aria-label": "Feature flags" },
        h("header", { className: "ps-feature-flag-heading" }, h("h2", null, "Feature flags"),
            h("button", { type: "button", className: "ps-mini-button", disabled: busy, onClick: () => controller.refreshFeatureFlags() }, "Refresh settings")),
        h("div", { role: "tablist", "aria-label": "Feature settings scope", className: "ps-feature-tabs" },
            [{ mode: "mine", label: "My settings" }, ...(isAdmin ? [{ mode: "cluster", label: "Cluster settings" }, { mode: "users", label: "User settings" }] : [])].map(tab => {
                const count = controller.getFeatureDraftCount?.(tab.mode) || 0;
                return h("button", { type: "button", key: tab.mode, role: "tab", "aria-selected": mode === tab.mode, disabled: features.saving,
                    className: "ps-mini-button", onClick: () => controller.selectFeatureScope(tab.mode) }, tab.label,
                count ? h("span", { className: "ps-feature-unsaved" }, `${count} unsaved`) : null);
            })),
        mode === "users" && isAdmin ? h("div", { className: "ps-feature-user" },
            h("form", { onSubmit: event => { event.preventDefault(); void controller.searchFeatureUsers(userQuery); } },
                h("label", null, "Find user ", h("input", { type: "search", value: userQuery,
                    "aria-label": "Find feature settings user", placeholder: "Name, email or identity", onChange: event => setUserQuery(event.target.value) })),
                h("button", { className: "ps-mini-button", disabled: features.usersLoading || features.saving }, "Search")),
            h("label", null, "User ", h("select", { "aria-label": "Feature settings user", value: features.userId ?? "", disabled: features.saving,
                onChange: event => controller.selectFeatureScope("users", event.target.value ? Number(event.target.value) : null) },
            h("option", { value: "" }, "Select a user"),
            (features.users || []).map(entry => h("option", { key: entry.userId, value: entry.userId }, `${entry.displayName || entry.email || entry.subject}${entry.displayName && entry.email ? ` — ${entry.email}` : ""}${features.selectedUserOutsideResults && entry.userId === features.userId ? " (current selection)" : ""}`)))),
            features.selectedUserOutsideResults ? h("p", { className: "ps-feature-explanation" }, "Current selection kept while you search.") : null,
            user ? h("p", { className: "ps-feature-user-identity" }, h("strong", null, userName), user.email ? h("span", null, user.email) : null)
                : features.userId ? h("p", null, `Selected user ID: ${features.userId}`) : null,
            features.users?.length >= 500 ? h("p", null, "Showing the first 500 users. Refine your search to find another user.") : null) : null,
        features.error ? h("p", { role: "alert" }, features.error) : null,
        features.metadataError ? h("p", { role: "status" }, features.metadataError) : null,
        isAdmin && workersError ? h("p", { role: "status" }, "Worker reports could not be refreshed. Settings delivery status is unavailable.") : null,
        features.notice ? h("p", { role: "status" }, features.notice) : null,
        features.loading ? h("p", { role: "status" }, "Loading feature settings…") : null,
        // Without a sandbox provider, "Tool sandboxes" would do nothing.
        (mode === "mine" || isAdmin ? features.data?.flags || [] : []).filter(flag => hasSandboxProvider || flag.featureKey !== TOOLS_SANDBOX_FEATURE).map(flag => flag.alwaysOn === true
            ? h(AlwaysOnFeatureFlagRow, { key: `${mode}:${features.userId}:${flag.featureKey}`, flag, mobile })
            : h(FeatureFlagRow, { key: `${mode}:${features.userId}:${flag.featureKey}`,
                flag, mode, busy, saving: features.saving, controller, workers, workersError, isAdmin, userName, mobile })),
        !features.loading && features.data?.flags?.length === 0 ? h("p", null, "No feature definitions are published.") : null);
}
