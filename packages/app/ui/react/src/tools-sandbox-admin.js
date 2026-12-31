import React from "react";
import {
    createToolsSandboxIdempotencyKey,
    extractContributionRows,
    formatTimestampCompact,
    formatToolsSandboxPerson,
    formatToolsSandboxSelection,
    formatToolsSandboxWorkspace,
} from "pilotswarm/ui-core";
import {
    askToolsSandboxAction,
    confirmToolsSandboxAction,
    createAdminToolsSandbox,
    dismissAdminToolsSandboxMutationError,
    extractContributionSelectOptions,
    invokeAdminContributionOperation,
    keyToToolsSandboxSelection,
    setAdminToolsSandboxDefault,
    setAdminToolsSandboxIncludeDeleted,
    toolsSandboxCreateSignature,
    toolsSandboxFormWorkspace,
    toolsSandboxSelectionToKey,
} from "../../core/src/tools-sandbox-admin.js";
import { ModalDialog } from "./modal-dialog.js";

const h = React.createElement;

export function ToolsSandboxRefusalBanner({ refusal, onDismiss = null }) {
    if (!refusal) return null;
    return h("div", { className: "ps-sandbox-refusal", role: "alert" },
        h("div", { className: "ps-sandbox-refusal__body" },
            refusal.code ? h("span", { className: "ps-sandbox-refusal__code" }, refusal.code) : null,
            h("span", { className: "ps-sandbox-refusal__message" }, refusal.message),
            refusal.retryHint ? h("span", { className: "ps-sandbox-refusal__hint" }, refusal.retryHint) : null),
        onDismiss
            ? h("button", {
                type: "button",
                className: "ps-sandbox-refusal__close",
                "aria-label": "Dismiss error",
                title: "Dismiss error",
                onClick: onDismiss,
            }, "×")
            : null);
}

function SandboxStateBadge({ state }) {
    if (!state) return h("span", { className: "ps-sandbox-badge is-muted" }, "—");
    const tone = state === "running" || state === "available" || state === "ready" || state === "verified" ? "is-ok"
        : (state === "deleting" || state === "deleted" || state === "unavailable" || state === "error") ? "is-bad"
        : (state === "preparing" || state === "starting" || state === "detaching" || state === "paused") ? "is-warn"
        : "is-muted";
    return h("span", { className: `ps-sandbox-badge ${tone}` }, state);
}

function CreateSandboxDialog({ profiles, busy, error, onDirty, onCancel, onSubmit }) {
    const titleId = React.useId();
    const nameId = React.useId();
    const profileIdField = React.useId();
    const rootId = React.useId();
    const folderId = React.useId();

    const availableProfiles = (profiles || []).filter((p) => p?.available !== false);
    const defaultProfile = availableProfiles[0]?.profileId || profiles?.[0]?.profileId || "";
    const [name, setName] = React.useState("");
    const [profileId, setProfileId] = React.useState(defaultProfile);
    const [workspaceRoot, setWorkspaceRoot] = React.useState("");
    const [workspaceFolder, setWorkspaceFolder] = React.useState("");
    const [folderError, setFolderError] = React.useState(null);
    const idemRef = React.useRef({ sig: "", key: createToolsSandboxIdempotencyKey() });

    React.useEffect(() => {
        if (!profileId && defaultProfile) setProfileId(defaultProfile);
    }, [defaultProfile, profileId]);

    const handleSubmit = (event) => {
        event.preventDefault();
        const trimmedName = name.trim();
        if (!trimmedName || !profileId) return;
        const { workspace, error: incomplete = null } = toolsSandboxFormWorkspace(workspaceRoot, workspaceFolder);
        setFolderError(incomplete);
        if (incomplete) return;
        const sig = toolsSandboxCreateSignature({ name: trimmedName, profileId, workspaceRoot, workspaceFolder });
        if (idemRef.current.sig !== sig) {
            idemRef.current = { sig, key: createToolsSandboxIdempotencyKey() };
        }
        onSubmit({
            name: trimmedName,
            profileId,
            workspace,
            idempotencyKey: idemRef.current.key,
        });
    };

    return h("div", { className: "ps-modal-backdrop", onClick: onCancel },
        h(ModalDialog, { className: "ps-modal ps-sandbox-create-dialog", titleId },
            h("header", { className: "ps-modal-header" },
                h("h3", { id: titleId, className: "ps-modal-title" }, "New named sandbox")),
            h("form", { className: "ps-sandbox-form", onSubmit: handleSubmit },
                folderError || error ? h(ToolsSandboxRefusalBanner, { refusal: folderError || error }) : null,
                h("div", { className: "ps-sandbox-field" },
                    h("label", { htmlFor: nameId }, "Sandbox name"),
                    h("input", {
                        id: nameId,
                        type: "text",
                        required: true,
                        maxLength: 200,
                        placeholder: "build-box",
                        value: name,
                        disabled: busy,
                        autoFocus: true,
                        onChange: (e) => { setName(e.target.value); onDirty?.(); },
                    })),
                h("div", { className: "ps-sandbox-field" },
                    h("label", { htmlFor: profileIdField }, "Profile"),
                    h("select", {
                        id: profileIdField,
                        value: profileId,
                        disabled: busy || !(profiles || []).length,
                        onChange: (e) => { setProfileId(e.target.value); onDirty?.(); },
                    },
                        (profiles || []).map((p) => h("option", { key: p.profileId, value: p.profileId },
                            `${p.label || p.profileId}${p.available === false ? " (unavailable)" : ""}`)))),
                h("div", { className: "ps-sandbox-field-pair" },
                    h("div", { className: "ps-sandbox-field" },
                        h("label", { htmlFor: rootId }, "Workspace root"),
                        h("input", {
                            id: rootId,
                            type: "text",
                            placeholder: "git",
                            value: workspaceRoot,
                            disabled: busy,
                            onChange: (e) => { setWorkspaceRoot(e.target.value); setFolderError(null); onDirty?.(); },
                        })),
                    h("div", { className: "ps-sandbox-field" },
                        h("label", { htmlFor: folderId }, "Workspace folder"),
                        h("input", {
                            id: folderId,
                            type: "text",
                            placeholder: "cart",
                            value: workspaceFolder,
                            disabled: busy,
                            onChange: (e) => { setWorkspaceFolder(e.target.value); setFolderError(null); onDirty?.(); },
                        }))),
                h("footer", { className: "ps-modal-footer ps-sandbox-form__footer" },
                    h("button", { type: "button", className: "ps-mini-button", disabled: busy, onClick: onCancel }, "Cancel"),
                    h("button", {
                        type: "submit",
                        className: "ps-mini-button is-primary",
                        disabled: busy || !name.trim() || !profileId,
                    }, busy ? "Creating…" : "Create sandbox")))));
}

function SandboxConfirmDialog({ title, message, confirmLabel, busy, danger = false, error = null, extra = null, onCancel, onConfirm }) {
    const titleId = React.useId();
    const messageId = React.useId();
    return h("div", { className: "ps-modal-backdrop", onClick: onCancel },
        h(ModalDialog, { className: "ps-modal ps-sandbox-confirm-dialog", titleId, messageId },
            h("header", { className: "ps-modal-header" },
                h("h3", { id: titleId, className: "ps-modal-title" }, title)),
            h("div", { className: "ps-sandbox-confirm-dialog__body" },
                h("p", { id: messageId }, message),
                extra,
                error ? h(ToolsSandboxRefusalBanner, { refusal: error }) : null),
            h("footer", { className: "ps-modal-footer ps-sandbox-form__footer" },
                h("button", { type: "button", className: "ps-mini-button", disabled: busy, onClick: onCancel }, "Cancel"),
                h("button", {
                    type: "button",
                    className: `ps-mini-button${danger ? " is-danger" : " is-primary"}`,
                    disabled: busy,
                    onClick: onConfirm,
                }, busy ? "Working…" : confirmLabel))));
}

function MySandboxesView({ controller, sb, mobile = false }) {
    const [createOpen, setCreateOpen] = React.useState(false);
    const [createError, setCreateError] = React.useState(null);
    const [createBusy, setCreateBusy] = React.useState(false);
    const [confirmAction, setConfirmAction] = React.useState(null);
    const [confirmBusy, setConfirmBusy] = React.useState(false);
    const [confirmError, setConfirmError] = React.useState(null);
    const [retireReason, setRetireReason] = React.useState("");

    const profileLabelById = React.useMemo(() => {
        const map = new Map();
        for (const p of sb.profiles || []) map.set(p.profileId, p.label || p.profileId);
        return map;
    }, [sb.profiles]);

    const sessionTitlesById = sb.sessionTitlesById || {};
    const workspacesById = sb.workspacesById || {};
    const sessionTitleFor = (sid, membershipState = null) => {
        if (sessionTitlesById[sid]) return sessionTitlesById[sid];
        if (membershipState === "detached" || membershipState === "revoked") return "Deleted session";
        return String(sid || "").slice(0, 8);
    };

    const activeSandboxes = (sb.sandboxes || []).filter((s) => s.state !== "deleted" && s.state !== "deleting");
    const userDefaultKey = toolsSandboxSelectionToKey(sb.defaults?.user);
    const deploymentDefaultKey = toolsSandboxSelectionToKey(sb.defaults?.deployment || { kind: "null" });
    const deploymentDefaultLabel = formatToolsSandboxSelection(sb.defaults?.deployment || { kind: "null" }, {
        profiles: sb.profiles,
        sandboxes: sb.sandboxes,
    });

    // A saved default that is gone stays in the list of its choices, so that the person sees it and can choose another one.
    const goneDefault = (key, selection, choices) => (key === "__default__" || key === "null" || choices.includes(key) ? null
        : h("option", { value: key }, `No longer exists · ${selection.kind === "shared" ? "Shared" : selection.profileId}`));
    const dedicatedKeys = (sb.dedicatedProfiles || []).map((p) => `dedicated:${p.profileId}`);

    const openCreate = () => {
        controller.openQuestion("sandboxDialog");
        dismissAdminToolsSandboxMutationError(controller);
        setCreateError(null);
        setCreateOpen(true);
    };

    const submitCreate = async (input) => {
        setCreateBusy(true);
        setCreateError(null);
        const isOpen = controller.openQuestion("sandboxDialog");
        const outcome = await createAdminToolsSandbox(controller, input);
        if (!isOpen()) return;
        setCreateBusy(false);
        if (!outcome?.ok) {
            setCreateError(outcome?.error || null);
            return;
        }
        setCreateOpen(false);
    };

    // Asks the person to confirm `action`, a retire only after its preview. A later question or Cancel makes this one count for nothing.
    const request = async (action) => {
        dismissAdminToolsSandboxMutationError(controller);
        setConfirmError(null);
        setRetireReason("");
        const isOpen = controller.openQuestion("sandboxDialog");
        const asked = await askToolsSandboxAction(controller, action);
        if (isOpen() && asked.action) setConfirmAction(asked.action);
    };
    const about = (row) => ({ sandboxId: row.sandboxId, name: row.name || row.sandboxId, version: row.version });
    const requestDelete = (row) => request({ kind: "delete", ...about(row) });
    const requestRetire = (row) => request({ kind: "retire", ...about(row) });
    const requestDetach = (detail, member) => request({
        kind: "detach", ...about(detail), sessionId: member.sessionId, sessionTitle: sessionTitleFor(member.sessionId, member.membershipState),
    });
    const closeConfirm = () => {
        controller.openQuestion("sandboxDialog");
        setConfirmAction(null);
        setConfirmError(null);
        setConfirmBusy(false);
    };
    const executeConfirm = async () => {
        if (!confirmAction) return;
        setConfirmBusy(true);
        setConfirmError(null);
        const isOpen = controller.openQuestion("sandboxDialog");
        const outcome = await confirmToolsSandboxAction(controller, confirmAction, { reason: retireReason.trim() || undefined });
        if (!isOpen()) return;
        if (outcome.ok) return closeConfirm();
        setConfirmBusy(false);
        setConfirmError(outcome.error);
        if (outcome.action) setConfirmAction(outcome.action);
    };

    const on = sb.enabled === true;
    const detail = sb.detail;
    const detailWorkspace = detail ? formatToolsSandboxWorkspace(detail.workspace) : null;
    const modalOpen = createOpen || Boolean(confirmAction);
    const paneError = !modalOpen ? (sb.error || sb.mutation?.error || null) : null;
    const sessionSandboxes = Array.isArray(sb.sessionSandboxes) ? sb.sessionSandboxes : [];

    return h("section", { className: "ps-admin-sandboxes", "aria-label": "My sandboxes" },
        h("div", { className: "ps-admin-sandboxes__header" },
            h("h3", null, "My sandboxes"),
            h("div", { className: "ps-admin-sandboxes__actions" },
                h("label", { className: "ps-sandbox-toggle" },
                    h("input", {
                        type: "checkbox",
                        checked: Boolean(sb.includeDeleted),
                        onChange: (e) => setAdminToolsSandboxIncludeDeleted(controller, e.target.checked),
                    }),
                    "Show deleted"),
                h("button", {
                    type: "button",
                    className: "ps-mini-button",
                    "aria-label": "Refresh sandboxes",
                    title: "Refresh sandboxes",
                    disabled: sb.loading,
                    onClick: () => void controller.refreshAdminToolsSandboxes(),
                }, sb.loading ? "…" : "↻"),
                !on ? null : h("button", {
                    type: "button",
                    className: "ps-mini-button is-primary",
                    disabled: sb.sharedProfiles.length === 0,
                    onClick: openCreate,
                }, "New sandbox"))),

        sb.enabled === false ? h("p", { className: "ps-sandbox-off-note", role: "note" },
            "Tool sandboxes are off for you. New sessions run their tools on the Worker. To choose a sandbox, turn on \"Tool sandboxes\" in Feature flags.") : null,

        h("div", { className: "ps-sandbox-defaults" },
            !on ? null : h("label", { className: "ps-sandbox-default-control" },
                h("span", null, "My default"),
                h("select", {
                    "aria-label": "My default sandbox",
                    value: userDefaultKey,
                    disabled: Boolean(sb.mutation?.pending),
                    onChange: (e) => void setAdminToolsSandboxDefault(controller, "user", keyToToolsSandboxSelection(e.target.value)),
                },
                    h("option", { value: "__default__" }, `Deployment default (${deploymentDefaultLabel})`),
                    h("option", { value: "null" }, "Worker"),
                    goneDefault(userDefaultKey, sb.defaults?.user, [...dedicatedKeys, ...activeSandboxes.map((s) => `shared:${s.sandboxId}`)]),
                    (sb.dedicatedProfiles || []).map((p) => h("option", {
                        key: p.profileId,
                        value: `dedicated:${p.profileId}`,
                        disabled: p.available === false,
                    }, `Dedicated · ${p.label || p.profileId}`)),
                    activeSandboxes.map((s) => h("option", {
                        key: s.sandboxId,
                        value: `shared:${s.sandboxId}`,
                    }, `Shared · ${s.name || s.sandboxId}`)))),
            sb.isAdmin
                ? h("label", { className: "ps-sandbox-default-control" },
                    h("span", null, "Deployment default"),
                    h("select", {
                        "aria-label": "Deployment default sandbox",
                        value: deploymentDefaultKey,
                        disabled: Boolean(sb.mutation?.pending),
                        onChange: (e) => void setAdminToolsSandboxDefault(controller, "deployment", keyToToolsSandboxSelection(e.target.value)),
                    },
                        h("option", { value: "null" }, "Worker"),
                        goneDefault(deploymentDefaultKey, sb.defaults?.deployment, dedicatedKeys),
                        // A reason is about this person only: other people can still use the profile.
                        (sb.dedicatedProfiles || []).map((p) => h("option", {
                            key: p.profileId,
                            value: `dedicated:${p.profileId}`,
                            disabled: p.available === false && !p.unavailableReason,
                        }, `Dedicated · ${p.label || p.profileId}`))))
                : null),

        paneError
            ? h(ToolsSandboxRefusalBanner, {
                refusal: paneError,
                onDismiss: () => dismissAdminToolsSandboxMutationError(controller),
            })
            : null,

        (sb.sandboxes || []).length === 0 && !sb.loading
            ? h("div", { className: "ps-sandbox-empty" },
                h("span", null, on ? "No named sandboxes yet. Select New sandbox to create one." : "No named sandboxes."))
            : mobile
                ? h("div", { className: "ps-sandbox-mobile-list", role: "list", "aria-label": "Named sandboxes" },
                    (sb.sandboxes || []).map((row) => {
                        const displayName = row.name || row.sandboxId.slice(0, 8);
                        const selected = sb.selectedSandboxId === row.sandboxId;
                        const profileLabel = profileLabelById.get(row.profileId) || row.profileId;
                        const wsText = workspacesById[row.sandboxId] || null;
                        const count = Number(row.boundSessionCount) || 0;
                        const metaLine = [profileLabel, wsText, `${count} ${count === 1 ? "session" : "sessions"}`].filter(Boolean).join(" · ");
                        return h("button", {
                            key: row.sandboxId,
                            type: "button",
                            role: "listitem",
                            className: `ps-sandbox-mobile-row${selected ? " is-selected" : ""}`,
                            "aria-label": `Inspect ${displayName}`,
                            onClick: () => void controller.inspectAdminToolsSandbox(row.sandboxId),
                        },
                            h("div", { className: "ps-sandbox-mobile-row__main" },
                                h("div", { className: "ps-sandbox-mobile-row__head" },
                                    h("strong", { className: "ps-sandbox-name-clamp", title: displayName }, displayName),
                                    h(SandboxStateBadge, { state: row.state })),
                                h("div", { className: "ps-sandbox-mobile-row__meta" }, metaLine)),
                            h("span", { className: "ps-sandbox-mobile-row__chevron", "aria-hidden": "true" }, "›"));
                    }))
                : h("div", { className: "ps-sandbox-table-wrap" },
                    h("table", { className: "ps-admin-sandboxes__table" },
                        h("thead", null,
                            h("tr", null,
                                h("th", null, "Name"),
                                h("th", null, "Profile"),
                                h("th", null, "Workspace"),
                                h("th", null, "State"),
                                h("th", null, "Members"),
                                h("th", null, "Updated"),
                                h("th", null, "Actions"))),
                        h("tbody", null,
                            (sb.sandboxes || []).map((row) => {
                                const displayName = row.name || row.sandboxId.slice(0, 8);
                                const selected = sb.selectedSandboxId === row.sandboxId;
                                const wsLabel = workspacesById[row.sandboxId] || "—";
                                return h("tr", { key: row.sandboxId, className: selected ? "is-selected" : "" },
                                    h("td", { title: row.sandboxId }, h("strong", { className: "ps-sandbox-name-clamp", title: displayName }, displayName)),
                                    h("td", null, profileLabelById.get(row.profileId) || row.profileId),
                                    h("td", null, wsLabel),
                                    h("td", null, h(SandboxStateBadge, { state: row.state })),
                                    h("td", null, Number(row.boundSessionCount) || 0),
                                    h("td", null, row.updatedAt ? formatTimestampCompact(row.updatedAt) : "—"),
                                    h("td", null,
                                        h("div", { className: "ps-sandbox-row-actions" },
                                            h("button", {
                                                type: "button",
                                                className: "ps-mini-button",
                                                "aria-label": `Inspect ${displayName}`,
                                                title: `Inspect ${displayName}`,
                                                onClick: () => void controller.inspectAdminToolsSandbox(row.sandboxId),
                                            }, "Inspect"),
                                            row.state !== "deleted" && row.state !== "deleting"
                                                ? h("button", {
                                                    type: "button",
                                                    className: "ps-mini-button is-danger",
                                                    "aria-label": `Delete ${displayName}`,
                                                    title: `Delete ${displayName}`,
                                                    onClick: () => requestDelete(row),
                                                }, "Delete")
                                                : null,
                                            sb.isAdmin && row.state !== "deleted"
                                                ? h("button", {
                                                    type: "button",
                                                    className: "ps-mini-button",
                                                    "aria-label": `Retire ${displayName}`,
                                                    title: `Retire ${displayName}`,
                                                    onClick: () => void requestRetire(row),
                                                }, "Retire")
                                                : null)));
                            })))),

        (sb.selectedSandboxId && (sb.detailLoading || sb.detailError || detail))
            ? h("section", { className: "ps-sandbox-detail", "aria-label": "Sandbox details" },
                h("header", { className: "ps-sandbox-detail__header" },
                    h("div", { className: "ps-sandbox-detail__title" },
                        h("h4", { className: "ps-sandbox-name-clamp", title: detail?.name || sb.selectedSandboxId }, detail?.name || sb.selectedSandboxId.slice(0, 8)),
                        detail ? h(SandboxStateBadge, { state: detail.state }) : null),
                    h("button", {
                        type: "button",
                        className: "ps-mini-button",
                        "aria-label": "Close sandbox details",
                        title: "Close sandbox details",
                        onClick: () => void controller.inspectAdminToolsSandbox(null),
                    }, "Close")),
                sb.detailLoading ? h("div", { className: "ps-sandbox-detail__loading" }, "Loading details…") : null,
                sb.detailError ? h(ToolsSandboxRefusalBanner, { refusal: sb.detailError }) : null,
                detail
                    ? h(React.Fragment, null,
                        h("dl", { className: "ps-sandbox-detail__grid" },
                            h("dt", null, "ID"),
                            h("dd", { title: detail.sandboxId }, h("code", null, detail.sandboxId.slice(0, 12))),
                            h("dt", null, "Owner"),
                            h("dd", null, formatToolsSandboxPerson(detail.owner)),
                            h("dt", null, "Profile"),
                            h("dd", { title: detail.profileRevision ? `${detail.profileId} (${detail.profileRevision})` : detail.profileId },
                                detail.profile?.label || detail.profileId),
                            h("dt", null, "Workspace"),
                            h("dd", { className: "ps-sandbox-detail__workspace" },
                                h("span", null, detailWorkspace?.checkoutLabel || "No workspace"),
                                (detailWorkspace?.folders || []).length > 0
                                    ? h("span", { className: "ps-sandbox-chips" },
                                        detailWorkspace.folders.map((f, i) => h("span", { key: `${f.name}:${i}`, className: "ps-sandbox-chip" }, `${f.name} (${f.accessLabel})`)))
                                    : null),
                            h("dt", null, "Pending cleanup"),
                            h("dd", null, detail.pendingCleanup?.count
                                ? `${detail.pendingCleanup.count} pending`
                                : "None")),
                        h("h5", { className: "ps-sandbox-detail__subhead" }, `Members (${(detail.members || []).length})`),
                        (detail.members || []).length === 0
                            ? h("div", { className: "ps-sandbox-detail__empty" }, "No bound sessions.")
                            : mobile
                                ? h("div", { className: "ps-sandbox-mobile-list" },
                                    detail.members.map((member, mIdx) => {
                                        const memberTitle = sessionTitleFor(member.sessionId, member.membershipState);
                                        return h("div", { key: `${member.sessionId}:${member.lifetimeId ?? mIdx}`, className: "ps-sandbox-mobile-card" },
                                            h("div", { className: "ps-sandbox-mobile-row__head" },
                                                h("strong", { title: member.sessionId }, memberTitle),
                                                h("span", { className: "ps-sandbox-chips" },
                                                    h(SandboxStateBadge, { state: member.membershipState }))),
                                            h("div", { className: "ps-sandbox-mobile-row__meta" },
                                                `${member.activeCallCount || 0} active calls${member.hasWriterLease ? " · writer active" : ""}`),
                                            member.membershipState === "active"
                                                ? h("div", { className: "ps-sandbox-mobile-card__actions" },
                                                    h("button", {
                                                        type: "button",
                                                        className: "ps-mini-button",
                                                        "aria-label": `Detach ${memberTitle} from ${detail.name || detail.sandboxId}`,
                                                        onClick: () => requestDetach(detail, member),
                                                    }, "Detach"))
                                                : null);
                                    }))
                                : h("div", { className: "ps-sandbox-table-wrap" },
                                    h("table", { className: "ps-admin-sandboxes__table" },
                                        h("thead", null,
                                            h("tr", null,
                                                h("th", null, "Session"),
                                                h("th", null, "Membership"),
                                                h("th", null, "Calls"),
                                                h("th", null, "Writer"),
                                                h("th", null, "Actions"))),
                                        h("tbody", null,
                                            detail.members.map((member, mIdx) => {
                                                const memberTitle = sessionTitleFor(member.sessionId, member.membershipState);
                                                return h("tr", { key: `${member.sessionId}:${member.lifetimeId ?? mIdx}` },
                                                    h("td", { title: member.sessionId }, memberTitle),
                                                    h("td", null,
                                                        h("div", { className: "ps-sandbox-row-actions" },
                                                            h(SandboxStateBadge, { state: member.membershipState }))),
                                                    h("td", null, String(member.activeCallCount || 0)),
                                                    h("td", null, member.hasWriterLease ? "active" : "—"),
                                                    h("td", null,
                                                        h("div", { className: "ps-sandbox-row-actions" },
                                                            member.membershipState === "active"
                                                                ? h("button", {
                                                                    type: "button",
                                                                    className: "ps-mini-button",
                                                                    "aria-label": `Detach ${memberTitle} from ${detail.name || detail.sandboxId}`,
                                                                    onClick: () => requestDetach(detail, member),
                                                                }, "Detach")
                                                                : null)));
                                            })))),
                        h("div", { className: "ps-sandbox-detail__footer" },
                            detail.state !== "deleted" && detail.state !== "deleting"
                                ? h("button", {
                                    type: "button",
                                    className: "ps-mini-button is-danger",
                                    "aria-label": `Delete ${detail.name || detail.sandboxId}`,
                                    onClick: () => requestDelete(detail),
                                }, "Delete")
                                : null,
                            sb.isAdmin && detail.state !== "deleted"
                                ? h("button", {
                                    type: "button",
                                    className: "ps-mini-button",
                                    "aria-label": `Retire ${detail.name || detail.sandboxId}`,
                                    onClick: () => void requestRetire(detail),
                                }, "Retire")
                                : null))
                    : null)
            : null,

        // Sketch 2b "Sandboxes of my sessions" derived from owned managed sessions
        sessionSandboxes.length > 0
            ? h("div", { className: "ps-sandbox-subsection" },
                h("h4", { className: "ps-sandbox-detail__subhead" }, `Sandboxes of my sessions (${sessionSandboxes.length})`),
                mobile
                    ? h("div", { className: "ps-sandbox-mobile-list" },
                        sessionSandboxes.map((row) => h("div", { key: row.sessionId, className: "ps-sandbox-mobile-card" },
                            h("div", { className: "ps-sandbox-mobile-row__head" },
                                h("strong", { title: row.sessionId }, row.title),
                                h(SandboxStateBadge, { state: row.computeState || row.membershipState })),
                            h("div", { className: "ps-sandbox-mobile-row__meta" }, row.sandboxLabel))))
                    : h("div", { className: "ps-sandbox-table-wrap" },
                        h("table", { className: "ps-admin-sandboxes__table" },
                            h("thead", null,
                                h("tr", null,
                                    h("th", null, "Session"),
                                    h("th", null, "Sandbox"),
                                    h("th", null, "State"),
                                    h("th", null, "Updated"))),
                            h("tbody", null,
                                sessionSandboxes.map((row) => h("tr", { key: row.sessionId },
                                    h("td", { title: row.sessionId }, row.title),
                                    h("td", null, row.sandboxLabel),
                                    h("td", null, h(SandboxStateBadge, { state: row.computeState || row.membershipState })),
                                    h("td", null, row.updatedAt ? formatTimestampCompact(row.updatedAt) : "—")))))))
            : null,

        // Available profiles table (provider-neutral, from listToolsSandboxProfiles)
        (sb.profiles || []).length > 0
            ? h("div", { className: "ps-sandbox-subsection" },
                h("h4", { className: "ps-sandbox-detail__subhead" }, `Available profiles (${sb.profiles.length})`),
                mobile
                    ? h("div", { className: "ps-sandbox-mobile-list" },
                        sb.profiles.map((p) => h("div", { key: p.profileId, className: "ps-sandbox-mobile-card" },
                            h("div", { className: "ps-sandbox-mobile-row__head" },
                                h("strong", { title: p.profileId }, p.label || p.profileId),
                                h(SandboxStateBadge, { state: p.available === false ? "unavailable" : "available" })),
                            h("div", { className: "ps-sandbox-mobile-row__meta" },
                                `${(p.modes || []).join(", ")}${p.accessSummary ? ` · ${p.accessSummary}` : ""}`),
                            p.unavailableReason ? h("div", { className: "ps-sandbox-reason" }, p.unavailableReason) : null)))
                    : h("div", { className: "ps-sandbox-table-wrap" },
                        h("table", { className: "ps-admin-sandboxes__table" },
                            h("thead", null,
                                h("tr", null,
                                    h("th", null, "Profile"),
                                    h("th", null, "Modes"),
                                    h("th", null, "Access"),
                                    h("th", null, "Tools"),
                                    h("th", null, "Status"))),
                            h("tbody", null,
                                sb.profiles.map((p) => h("tr", { key: p.profileId },
                                    h("td", { title: p.profileId }, h("strong", null, p.label || p.profileId)),
                                    h("td", null, (p.modes || []).join(", ") || "—"),
                                    h("td", null, p.accessSummary || "—"),
                                    h("td", null, Array.isArray(p.programs) && p.programs.length ? p.programs.join(", ") : "—"),
                                    h("td", null,
                                        h(SandboxStateBadge, { state: p.available === false ? "unavailable" : "available" }),
                                        p.unavailableReason ? h("div", { className: "ps-sandbox-reason" }, p.unavailableReason) : null)))))))
            : null,

        createOpen
            ? h(CreateSandboxDialog, {
                profiles: sb.sharedProfiles,
                busy: createBusy,
                error: createError,
                onDirty: () => setCreateError(null),
                onCancel: () => {
                    controller.openQuestion("sandboxDialog");
                    setCreateOpen(false);
                    setCreateError(null);
                    setCreateBusy(false);
                },
                onSubmit: submitCreate,
            })
            : null,

        confirmAction
            ? h(SandboxConfirmDialog, {
                title: confirmAction.kind === "delete"
                    ? `Delete "${confirmAction.name}"`
                    : confirmAction.kind === "detach"
                        ? `Detach "${confirmAction.sessionTitle || confirmAction.sessionId.slice(0, 8)}"`
                        : `Retire "${confirmAction.name}"`,
                message: confirmAction.kind === "delete"
                    ? `Delete named sandbox "${confirmAction.name}"? Its processes stop, and files that are only in the sandbox are deleted. Push your Git work first: you cannot open its checkout afterwards.`
                    : confirmAction.kind === "detach"
                        ? `Permanently detach "${confirmAction.sessionTitle || confirmAction.sessionId.slice(0, 8)}" from "${confirmAction.name}"? It cannot return to Worker. The transcript remains readable.`
                        : `Retire "${confirmAction.name}"? ${confirmAction.affectedSessions.length} session(s) will be detached. Files in its folders stay; files that are only in the sandbox are deleted.`,
                confirmLabel: confirmAction.kind === "delete"
                    ? "Confirm delete"
                    : confirmAction.kind === "detach"
                        ? "Confirm detach"
                        : "Confirm retire",
                danger: confirmAction.kind === "delete" || confirmAction.kind === "retire",
                busy: confirmBusy,
                error: confirmError,
                extra: confirmAction.kind === "retire"
                    ? h(React.Fragment, null,
                        confirmAction.affectedSessions.length > 0
                            ? h("div", { className: "ps-sandbox-affected" },
                                h("strong", null, "Affected sessions"),
                                h("ul", null,
                                    confirmAction.affectedSessions.map((item, idx) => h("li", { key: `${item.sessionId}:${item.lifetimeId ?? idx}`, title: item.sessionId },
                                        `${sessionTitleFor(item.sessionId, item.membershipState)} (${item.membershipState})`))))
                            : null,
                        h("div", { className: "ps-sandbox-field" },
                            h("label", { htmlFor: "ps-sandbox-retire-reason" }, "Reason (optional)"),
                            h("input", {
                                id: "ps-sandbox-retire-reason",
                                type: "text",
                                value: retireReason,
                                disabled: confirmBusy,
                                placeholder: "Maintenance",
                                onChange: (e) => setRetireReason(e.target.value),
                            })))
                    : null,
                onCancel: closeConfirm,
                onConfirm: executeConfirm,
            })
            : null);
}

function ContributionActionDialog({ controller, contribution, action, rowContext, onCancel, onDone }) {
    const titleId = React.useId();
    const opSpec = (contribution.operations || []).find((op) => op.name === action.operation) || null;
    const opsByName = React.useMemo(
        () => new Map((contribution.operations || []).map((op) => [op.name, op])),
        [contribution.operations],
    );
    const fields = Array.isArray(action.fields) ? action.fields : [];
    const [values, setValues] = React.useState(() => {
        const init = {};
        for (const f of fields) {
            const schemaProp = opSpec?.inputSchema?.properties?.[f.key];
            if (rowContext && Object.prototype.hasOwnProperty.call(rowContext, f.key)) {
                init[f.key] = rowContext[f.key];
            } else if (f.kind === "boolean") {
                // Never invent true; honor inputSchema default or false.
                init[f.key] = typeof schemaProp?.default === "boolean" ? schemaProp.default : false;
            } else if (schemaProp?.default !== undefined && schemaProp?.default !== null) {
                init[f.key] = String(schemaProp.default);
            } else {
                init[f.key] = "";
            }
        }
        return init;
    });
    const [optionsByField, setOptionsByField] = React.useState({});
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);

    React.useEffect(() => {
        let cancelled = false;
        const selectFields = fields.filter((f) => f.kind === "select" && f.optionsFromOperation);
        for (const field of selectFields) {
            const optSchema = opsByName.get(field.optionsFromOperation)?.outputSchema || null;
            void invokeAdminContributionOperation(controller, contribution.id, field.optionsFromOperation, {})
                .then((outcome) => {
                    if (cancelled || !outcome?.ok) return;
                    const opts = extractContributionSelectOptions(outcome.result, optSchema);
                    setOptionsByField((prev) => ({ ...prev, [field.key]: opts }));
                    setValues((prev) => (prev[field.key] ? prev : { ...prev, [field.key]: opts[0]?.value || "" }));
                });
        }
        return () => { cancelled = true; };
    }, [controller, contribution.id, action.id]);

    const handleSubmit = async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        const input = {};
        if (rowContext && rowContext.__rowKey && rowContext.__rowId !== undefined) {
            const schemaProps = opSpec?.inputSchema?.properties;
            if (!schemaProps || Object.prototype.hasOwnProperty.call(schemaProps, rowContext.__rowKey)) {
                input[rowContext.__rowKey] = rowContext.__rowId;
            }
        }
        for (const f of fields) {
            const raw = values[f.key];
            if (f.kind === "boolean") {
                input[f.key] = Boolean(raw);
            } else if (f.kind === "number") {
                if (raw !== "" && raw !== null && raw !== undefined) {
                    input[f.key] = Number(raw);
                }
            } else if (raw !== "" && raw !== null && raw !== undefined) {
                input[f.key] = String(raw);
            }
        }
        const outcome = await invokeAdminContributionOperation(controller, contribution.id, action.operation, input);
        setBusy(false);
        if (!outcome?.ok) {
            setError(outcome?.error || null);
            return;
        }
        onDone();
    };

    const confirmText = action.confirmMessage
        || (fields.length === 0 ? `Run "${action.label}"?` : null);

    return h("div", { className: "ps-modal-backdrop", onClick: onCancel },
        h(ModalDialog, { className: "ps-modal ps-admin-contribution-dialog", titleId },
            h("header", { className: "ps-modal-header" },
                h("h3", { id: titleId, className: "ps-modal-title" }, action.label)),
            h("form", { className: "ps-sandbox-form", onSubmit: handleSubmit },
                confirmText ? h("p", { className: "ps-sandbox-form__note" }, confirmText) : null,
                error ? h(ToolsSandboxRefusalBanner, { refusal: error }) : null,
                fields.map((field) => {
                    const id = `ps-ext-field-${action.id}-${field.key}`;
                    if (field.kind === "boolean") {
                        return h("label", { key: field.key, htmlFor: id, className: "ps-sandbox-toggle" },
                            h("input", {
                                id,
                                type: "checkbox",
                                checked: Boolean(values[field.key]),
                                disabled: busy,
                                onChange: (e) => setValues((prev) => ({ ...prev, [field.key]: e.target.checked })),
                            }),
                            field.label);
                    }
                    if (field.kind === "select") {
                        const schemaEnum = opSpec?.inputSchema?.properties?.[field.key]?.enum;
                        const opts = optionsByField[field.key]
                            || (Array.isArray(schemaEnum) ? schemaEnum.map((v) => ({ value: String(v), label: String(v) })) : []);
                        return h("div", { key: field.key, className: "ps-sandbox-field" },
                            h("label", { htmlFor: id }, field.label),
                            h("select", {
                                id,
                                required: Boolean(field.required),
                                value: values[field.key] ?? "",
                                disabled: busy,
                                onChange: (e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value })),
                            },
                                opts.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label))));
                    }
                    return h("div", { key: field.key, className: "ps-sandbox-field" },
                        h("label", { htmlFor: id }, field.label),
                        h("input", {
                            id,
                            type: field.kind === "number" ? "number" : "text",
                            required: Boolean(field.required),
                            value: values[field.key] ?? "",
                            disabled: busy,
                            onChange: (e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value })),
                        }));
                }),
                h("footer", { className: "ps-modal-footer ps-sandbox-form__footer" },
                    h("button", { type: "button", className: "ps-mini-button", disabled: busy, onClick: onCancel }, "Cancel"),
                    h("button", { type: "submit", className: "ps-mini-button is-primary", disabled: busy }, busy ? "Working…" : action.label)))));
}

function AdminContributionPane({ controller, contribution, contributionData, mobile = false }) {
    const view = contribution?.view;
    const tables = Array.isArray(view?.tables) ? view.tables : [];
    const actions = Array.isArray(view?.actions) ? view.actions : [];
    const sectionActions = actions.filter((a) => a.scope === "section");
    const actionById = React.useMemo(() => new Map(actions.map((a) => [a.id, a])), [actions]);
    const opsByName = React.useMemo(
        () => new Map((contribution?.operations || []).map((op) => [op.name, op])),
        [contribution?.operations],
    );
    const [activeDialog, setActiveDialog] = React.useState(null);
    const [rowActionError, setRowActionError] = React.useState(null);

    const refreshTables = React.useCallback(() => {
        for (const table of tables) {
            if (table?.listOperation) {
                void invokeAdminContributionOperation(controller, contribution.id, table.listOperation, {});
            }
        }
    }, [controller, contribution?.id, tables]);

    React.useEffect(() => {
        refreshTables();
    }, [contribution?.id]);

    if (!view) return null;

    const triggerRowAction = async (table, action, row) => {
        setRowActionError(null);
        const rowId = row?.[table.rowKey];
        const opSpec = opsByName.get(action.operation);
        // Mutating row actions always open a confirmation dialog; only read-only actions with no fields run directly.
        if ((action.fields || []).length === 0 && !action.confirmMessage && opSpec?.mutates === false) {
            const outcome = await invokeAdminContributionOperation(controller, contribution.id, action.operation, {
                [table.rowKey]: rowId,
            });
            if (!outcome?.ok) {
                setRowActionError(outcome?.error || null);
                return;
            }
            refreshTables();
            return;
        }
        setActiveDialog({ action, rowContext: { ...row, __rowKey: table.rowKey, __rowId: rowId } });
    };

    const renderCell = (col, value) => {
        if (value === null || value === undefined || value === "") return "—";
        if (col.kind === "badge") return h(SandboxStateBadge, { state: String(value) });
        if (col.kind === "timestamp") return formatTimestampCompact(value);
        if (col.kind === "count") {
            const num = Number(value);
            return Number.isFinite(num) ? num.toLocaleString("en-US") : String(value);
        }
        return String(value);
    };

    return h("section", { className: "ps-admin-contribution", "aria-label": view.title },
        h("div", { className: "ps-admin-sandboxes__header" },
            h("h3", null, view.title),
            h("div", { className: "ps-admin-sandboxes__actions" },
                h("button", {
                    type: "button",
                    className: "ps-mini-button",
                    "aria-label": `Refresh ${view.title}`,
                    title: `Refresh ${view.title}`,
                    onClick: refreshTables,
                }, "↻"),
                sectionActions.map((action) => h("button", {
                    key: action.id,
                    type: "button",
                    className: "ps-mini-button is-primary",
                    onClick: () => setActiveDialog({ action, rowContext: null }),
                }, action.label)))),

        rowActionError ? h(ToolsSandboxRefusalBanner, { refusal: rowActionError, onDismiss: () => setRowActionError(null) }) : null,

        tables.map((table) => {
            const opState = contributionData?.[table.listOperation] || {};
            const listSchema = opsByName.get(table.listOperation)?.outputSchema || null;
            const rows = extractContributionRows(opState.result, listSchema);
            const rowActions = (table.rowActions || []).map((id) => actionById.get(id)).filter(Boolean);
            return h("div", { key: table.id, className: "ps-admin-contribution__table-block" },
                h("h4", null, table.title),
                opState.error ? h(ToolsSandboxRefusalBanner, { refusal: opState.error }) : null,
                opState.loading && rows.length === 0
                    ? h("div", { className: "ps-sandbox-detail__loading" }, "Loading…")
                    : mobile
                        ? h("div", { className: "ps-sandbox-mobile-list" },
                            rows.length === 0
                                ? h("div", { className: "ps-sandbox-empty" }, "No entries.")
                                : rows.map((row, idx) => h("div", { key: String(row?.[table.rowKey] ?? idx), className: "ps-sandbox-mobile-card" },
                                    h("dl", { className: "ps-sandbox-detail__grid" },
                                        (table.columns || []).map((col) => h(React.Fragment, { key: col.key },
                                            h("dt", null, col.label),
                                            h("dd", null, renderCell(col, row?.[col.key]))))),
                                    rowActions.length > 0
                                        ? h("div", { className: "ps-sandbox-mobile-card__actions" },
                                            rowActions.map((action) => h("button", {
                                                key: action.id,
                                                type: "button",
                                                className: "ps-mini-button",
                                                "aria-label": `${action.label} ${row?.[table.rowKey] ?? ""}`.trim(),
                                                onClick: () => void triggerRowAction(table, action, row),
                                            }, action.label)))
                                        : null)))
                        : h("div", { className: "ps-sandbox-table-wrap" },
                            h("table", { className: "ps-admin-sandboxes__table" },
                                h("thead", null,
                                    h("tr", null,
                                        (table.columns || []).map((col) => h("th", { key: col.key }, col.label)),
                                        rowActions.length > 0 ? h("th", null, "Actions") : null)),
                                h("tbody", null,
                                    rows.length === 0
                                        ? h("tr", null, h("td", { colSpan: (table.columns || []).length + (rowActions.length > 0 ? 1 : 0) }, "No entries."))
                                        : rows.map((row, idx) => h("tr", { key: String(row?.[table.rowKey] ?? idx) },
                                            (table.columns || []).map((col) => h("td", { key: col.key }, renderCell(col, row?.[col.key]))),
                                            rowActions.length > 0
                                                ? h("td", null,
                                                    h("div", { className: "ps-sandbox-row-actions" },
                                                        rowActions.map((action) => h("button", {
                                                            key: action.id,
                                                            type: "button",
                                                            className: "ps-mini-button",
                                                            "aria-label": `${action.label} ${row?.[table.rowKey] ?? ""}`.trim(),
                                                            onClick: () => void triggerRowAction(table, action, row),
                                                        }, action.label))))
                                                : null))))));
        }),

        activeDialog
            ? h(ContributionActionDialog, {
                controller,
                contribution,
                action: activeDialog.action,
                rowContext: activeDialog.rowContext,
                onCancel: () => setActiveDialog(null),
                onDone: () => { setActiveDialog(null); refreshTables(); },
            })
            : null);
}

export function AdminToolsSandboxesPane({ controller, view, mobile = false }) {
    const sb = view?.sandboxes || {};
    const contributions = Array.isArray(sb.contributions) ? sb.contributions : [];
    const page = sb.page || "mine";
    const activeContribution = page.startsWith("ext:")
        ? contributions.find((c) => c.id === page.slice("ext:".length)) || null
        : null;

    const switcher = mobile && contributions.length > 0
        ? h("nav", { className: "ps-sandbox-mobile-tabs", "aria-label": "Sandbox pages" },
            h("button", {
                type: "button",
                className: `ps-mini-button${!activeContribution ? " is-primary" : ""}`,
                onClick: () => controller.setAdminToolsSandboxPage("mine"),
            }, "My sandboxes"),
            contributions.map((c) => h("button", {
                key: c.id,
                type: "button",
                className: `ps-mini-button${activeContribution?.id === c.id ? " is-primary" : ""}`,
                onClick: () => controller.setAdminToolsSandboxPage(`ext:${c.id}`),
            }, c.view?.title || c.id)))
        : null;

    return h("div", { className: `ps-admin-sandboxes-root${mobile ? " is-mobile" : ""}` },
        switcher,
        activeContribution
            ? h(AdminContributionPane, {
                controller,
                contribution: activeContribution,
                contributionData: sb.contributionData || {},
                mobile,
            })
            : h(MySandboxesView, { controller, sb, mobile }));
}
