import React from "react";
import { getTheme } from "pilotswarm/ui-core";
import { confirmAdminPackageDelete } from "./admin-package-delete.js";
import { useControllerSelector } from "./use-controller-state.js";

export function AdminPackageDetailPane({ controller, view, mobile = false }) {
    const packages = view.packages || {};
    const detail = packages.detail;
    if (!packages.selectedName) {
        return React.createElement("div", { className: "ps-admin-detail is-empty" },
            React.createElement("h3", null, "Packages"),
            React.createElement("p", { className: "ps-admin-console__hint" },
                packages.empty
                    ? "No packages yet. Add reusable skills, tools, MCP integrations, or authored agent workflows from a repo or folder — or use `pilotswarm agents push ./my-kit`."
                    : "Select a package from the tree to see its detail, versions, and files."));
    }
    const confirmDelete = () => confirmAdminPackageDelete(controller, detail);
    const act = (kind, arg) => () => controller.runAdminPackageAction(kind, arg);
    const pending = detail.actionPending;
    // Download is a pure read that streams to the browser, so it does not go
    // through runAdminPackageAction (which mutates and refreshes the detail).
    const downloadPackage = async () => {
        try {
            await controller.transport.saveAgentPackageDownload(
                detail.name,
                detail.activeSemver ?? null,
                { scope: detail.scope, owner: detail.owner ?? null },
            );
        } catch (err) {
            window.alert(`Could not download ${detail.name}: ${err?.message || err}`);
        }
    };
    return React.createElement("div", { className: "ps-admin-detail" },
        detail.error
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" },
                `Package load failed: ${detail.error}`)
            : null,
        detail.loading
            ? React.createElement("p", { className: "ps-admin-console__hint" }, "Loading package…")
            : null,
        React.createElement("div", { className: "ps-admin-detail__head" },
            React.createElement("h3", null, detail.name),
            React.createElement("span", { className: `ps-scope-badge is-${detail.scope}` }, detail.scope),
            !detail.enabled ? React.createElement("span", { className: "ps-scope-badge is-off" }, "disabled") : null),
        detail.description ? React.createElement("p", { className: "ps-admin-detail__desc" }, detail.description) : null,
        React.createElement("dl", { className: "ps-admin-detail__meta" },
            React.createElement("dt", null, "Version"),
            React.createElement("dd", null, detail.activeSemver
                ? `${detail.activeSemver} · sha ${detail.activeSha12 || "?"} · ${detail.sizeText}`
                : "no active version"),
            detail.fleet
                ? [React.createElement("dt", { key: "fk" }, "Fleet"), React.createElement("dd", { key: "fv", className: "is-ok" }, detail.fleet.text)]
                : null,
            React.createElement("dt", null, "Created"),
            React.createElement("dd", null, `${detail.createdBy || "unknown"} · ${detail.createdAtText}`)),
        detail.agents.length
            ? React.createElement("div", null,
                React.createElement("div", { className: "ps-admin-detail__label" }, "Agents in this package"),
                React.createElement("div", { className: "ps-admin-detail__chips" },
                    detail.agents.map((agent) => React.createElement("span", { key: agent.name, className: "ps-agent-chip", title: agent.description },
                        agent.name,
                        agent.toolCount ? React.createElement("i", null, ` · ${agent.toolCount} tools`) : null))))
            : null,
        detail.versions.length
            ? React.createElement("div", null,
                React.createElement("div", { className: "ps-admin-detail__label" }, "Versions"),
                React.createElement("div", { className: "ps-admin-versions" },
                    detail.versions.map((version) => React.createElement("div", {
                        key: version.semver,
                        className: `ps-admin-version${version.active ? " is-active" : ""}`,
                    },
                        React.createElement("b", null, version.semver),
                        React.createElement("span", null, version.sha12),
                        React.createElement("span", null, version.dateText),
                        version.active
                            ? React.createElement("span", { className: "is-ok" }, "● active")
                            : (detail.canEdit && !mobile
                                ? React.createElement("button", { type: "button", className: "ps-mini-button", onClick: act("pin", version.semver), disabled: Boolean(pending) }, "Pin")
                                : null)))))
            : null,
        // Editors live on the shared copy only. Everyone sees the list;
        // only the owner/admin changes it.
        detail.scope === "shared"
            ? React.createElement(AdminPackageEditorsSection, { controller, detail, pending })
            : null,
        detail.canEdit
            ? React.createElement("div", { className: "ps-admin-detail__actions" },
                detail.source && detail.canManage && !mobile
                    ? React.createElement("button", { type: "button", className: "ps-primary-button", onClick: act("sync"), disabled: Boolean(pending) },
                        pending === "sync" ? "Syncing…" : "Sync now")
                    : null,
                // Publishing a new version is the same job as adding one, so it
                // is the same dialog with the destination already chosen.
                !mobile ? React.createElement("button", {
                    type: "button",
                    className: "ps-primary-button",
                    onClick: () => controller.openAdminUpdatePackage(detail.name, detail.scope),
                    disabled: Boolean(pending),
                    title: `Publish a new version of ${detail.name} from a repo folder`,
                }, "Update") : null,
                // Promote MOVES this row to shared scope, so it only works
                // while the shared name is free. Once a shared copy exists,
                // the update path is republish: this version's exact bytes
                // become a new version of the existing shared package.
                !mobile && detail.scope === "user" && detail.hasSharedCounterpart
                    ? React.createElement("button", {
                        type: "button",
                        className: "ps-mini-button",
                        onClick: act("republish", detail.activeSemver),
                        disabled: Boolean(pending) || !detail.activeSemver,
                        title: `Publish ${detail.name}@${detail.activeSemver ?? "?"} into the existing shared package`,
                    }, pending === "republish" ? "Publishing…" : `Publish ${detail.activeSemver ?? ""} to shared`)
                    : (detail.canManage && !mobile
                        ? React.createElement("button", { type: "button", className: "ps-mini-button", onClick: act(detail.scope === "shared" ? "demote" : "promote"), disabled: Boolean(pending),
                            title: detail.scope === "shared" && detail.editors.length ? "Demoting revokes every editor grant" : undefined },
                            detail.scope === "shared" ? "Demote to user" : "Promote to shared")
                        : null),
                !mobile && detail.scope === "shared" && !detail.hasOwnUserCounterpart
                    ? React.createElement("button", {
                        type: "button",
                        className: "ps-mini-button",
                        onClick: act("republish", detail.activeSemver),
                        disabled: Boolean(pending) || !detail.activeSemver,
                        title: "Copy the active version into your user scope as a private test bench",
                    }, pending === "republish" ? "Copying…" : "Copy to my user scope")
                    : null,
                // Getting a published package back OUT. The Web API has always
                // served it; without this the only way was the CLI, which is a
                // strange gap for a console that can publish, promote and
                // delete. Feature-detected: a host with nowhere to put a file
                // does not offer it.
                typeof controller.transport.saveAgentPackageDownload === "function"
                    ? React.createElement("button", {
                        type: "button",
                        className: "ps-mini-button",
                        onClick: () => downloadPackage(),
                        disabled: Boolean(pending) || !detail.activeSemver,
                        title: `Download ${detail.name}@${detail.activeSemver ?? "?"} as the .tgz the CLI would push`,
                    }, pending === "download" ? "Downloading…" : "Download")
                    : null,
                React.createElement("button", { type: "button", className: "ps-mini-button", onClick: act(detail.enabled ? "disable" : "enable"), disabled: Boolean(pending) },
                    detail.enabled ? "Disable" : "Enable"),
                detail.canManage && !mobile
                    ? React.createElement("button", { type: "button", className: "ps-mini-button is-danger", onClick: confirmDelete, disabled: Boolean(pending) }, "Delete")
                    : null)
            : React.createElement("p", { className: "ps-admin-console__hint" },
                "Read-only: only the package creator, a granted editor, or an admin can modify it."),
        detail.actionError
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, detail.actionError)
            : null);
}

/**
 * Editors of a SHARED package: named users who may publish, pin and
 * enable/disable it (never scope, delete, or this list). Everyone who can
 * see the package sees the list; only the owner/admin changes it. Grantees
 * are picked from the same member directory the session-share dialog uses.
 */
function AdminPackageEditorsSection({ controller, detail, pending }) {
    const [query, setQuery] = React.useState("");
    const [directory, setDirectory] = React.useState([]);
    React.useEffect(() => {
        if (!detail.canManage || typeof controller.transport.listKnownUsers !== "function") return undefined;
        let cancelled = false;
        controller.transport.listKnownUsers({ limit: 500 })
            .then((users) => { if (!cancelled) setDirectory(Array.isArray(users) ? users : []); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [controller, detail.canManage]);

    const editorKeys = new Set(detail.editors.map((e) => `${e.provider}${e.subject}`));
    const q = query.trim().toLowerCase();
    const suggestions = q
        ? directory.filter((u) => !editorKeys.has(`${u.provider}${u.subject}`) && (
            (u.displayName && u.displayName.toLowerCase().includes(q))
            || (u.email && u.email.toLowerCase().includes(q))
            || (u.subject && u.subject.toLowerCase().includes(q)))).slice(0, 8)
        : [];
    const grant = (user) => {
        if (!user?.provider || !user?.subject) return;
        setQuery("");
        controller.runAdminPackageAction("grantEditor", { provider: user.provider, subject: user.subject });
    };
    // Enter/Add grants only an EXACT match, or the single remaining
    // suggestion. A typo must never hand write access to whoever happens
    // to sort first in the directory — the person picks from the list.
    const grantTyped = () => {
        const text = query.trim();
        if (!text) return;
        const exact = directory.find((u) =>
            (u.displayName && u.displayName.toLowerCase() === text.toLowerCase())
            || (u.email && u.email.toLowerCase() === text.toLowerCase())
            || (u.subject && u.subject.toLowerCase() === text.toLowerCase()));
        if (exact) return grant(exact);
        if (suggestions.length === 1) return grant(suggestions[0]);
    };

    return React.createElement("div", { className: "ps-admin-editors" },
        React.createElement("div", { className: "ps-admin-detail__label" }, "Editors"),
        detail.editors.length
            ? React.createElement("div", { className: "ps-admin-detail__chips" },
                detail.editors.map((e) => React.createElement("span", {
                    key: `${e.provider}${e.subject}`,
                    className: "ps-agent-chip",
                    title: `${e.provider}:${e.subject}${e.grantedByDisplay ? ` · granted by ${e.grantedByDisplay}` : ""}`,
                },
                    e.label,
                    detail.canManage
                        ? React.createElement("button", {
                            type: "button",
                            className: "ps-chip-remove",
                            "aria-label": `Remove editor ${e.label}`,
                            disabled: Boolean(pending),
                            onClick: () => controller.runAdminPackageAction("revokeEditor", { provider: e.provider, subject: e.subject }),
                        }, "×")
                        : null)))
            : React.createElement("p", { className: "ps-admin-console__hint" },
                detail.canManage
                    ? "No editors yet. Add a person to let them publish, pin and enable this package. Grants are revoked if the package is demoted."
                    : "Only the owner and admins can change this package."),
        detail.canManage
            ? React.createElement("div", { className: "ps-admin-editors__add" },
                React.createElement("input", {
                    type: "text",
                    className: "ps-input",
                    placeholder: "Add editor by name, email, or id…",
                    value: query,
                    disabled: Boolean(pending),
                    onChange: (event) => setQuery(event.target.value),
                    onKeyDown: (event) => { if (event.key === "Enter") { event.preventDefault(); grantTyped(); } },
                    "aria-label": "Add editor",
                }),
                React.createElement("button", { type: "button", className: "ps-mini-button", onClick: grantTyped, disabled: Boolean(pending) || !query.trim() }, "Add"),
                suggestions.length
                    ? React.createElement("div", { className: "ps-admin-editors__suggestions", role: "listbox" },
                        suggestions.map((u) => React.createElement("button", {
                            key: `${u.provider}${u.subject}`,
                            type: "button",
                            role: "option",
                            className: "ps-admin-editors__suggestion",
                            onClick: () => grant(u),
                        }, u.displayName || u.email || u.subject, u.email && u.displayName ? React.createElement("i", null, ` ${u.email}`) : null)))
                    : null)
            : null);
}

export function AdminAddPackageDialog({ controller, dialog }) {
    // The authoring guide is DEPLOYMENT config: a layered app ships its own,
    // carrying the base instructions plus the skills, tools and MCP servers
    // that only exist on that fleet.
    const guideUrl = useControllerSelector(controller, (state) => state.docs?.agentPackageGuideUrl || null);
    const setField = (field) => (event) => controller.setAdminAddPackageField(field, event.target.value);
    const kinds = [["repo", "GitHub / Azure DevOps"], ["upload", "Upload folder"]];
    const isRepo = dialog.kind === "repo" || dialog.kind === "github" || dialog.kind === "ado";
    const folderRef = React.useRef(null);
    const [reading, setReading] = React.useState(false);
    const UPLOAD_LIMIT = 2 * 1024 * 1024;
    const onSubmit = (event) => {
        event.preventDefault();
        if (reading || dialog.submitting) return;
        if (dialog.kind === "upload") {
            const input = folderRef.current;
            if (!input?.files?.length) {
                controller.failAdminAddPackage("Choose a package folder first.");
                return;
            }
            // Filter and size-check BEFORE reading a single byte: a folder
            // with node_modules must not freeze the tab base64-reading
            // megabytes the server would reject anyway.
            const picked = [...input.files]
                .map((file) => ({
                    file,
                    path: file.webkitRelativePath.split("/").slice(1).join("/") || file.name,
                }))
                .filter(({ path: rel }) => rel
                    && !rel.split("/").includes("node_modules")
                    && !rel.split("/").includes(".git"));
            const totalBytes = picked.reduce((sum, { file }) => sum + file.size, 0);
            if (picked.length === 0) {
                controller.failAdminAddPackage("The chosen folder has no uploadable files.");
                return;
            }
            if (totalBytes > UPLOAD_LIMIT) {
                controller.failAdminAddPackage(
                    `Folder is ${(totalBytes / (1024 * 1024)).toFixed(1)} MB after filtering — the upload envelope is 2 MB. Use a repo/URL source or 'pilotswarm agents push' for larger packages.`,
                );
                return;
            }
            setReading(true);
            Promise.all(picked.map(({ file, path: rel }) => new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(new Error(`could not read ${rel}`));
                reader.onload = () => resolve({
                    path: rel,
                    contentBase64: String(reader.result).split(",", 2)[1] || "",
                });
                reader.readAsDataURL(file);
            })))
                .then((payload) => controller.submitAdminUploadPackage(payload, dialog.scope))
                .catch((error) => controller.failAdminAddPackage(error?.message || "Could not read the chosen folder."))
                .finally(() => setReading(false));
            return;
        }
        controller.submitAdminAddPackage().catch(() => {});
    };
    return React.createElement("div", { className: "ps-modal-backdrop", onClick: () => controller.closeAdminAddPackage() },
        React.createElement("form", {
            className: "ps-modal ps-admin-add",
            onClick: (event) => event.stopPropagation(),
            // A form containing a type=password input is treated as a SIGN-IN
            // form by Safari/Chrome, which then offer saved credentials on the
            // nearest text input — the link box. These opt the whole form (and
            // the password managers) out of that heuristic.
            autoComplete: "off",
            onSubmit,
        },
            React.createElement("div", { className: "ps-modal-header" },
                React.createElement("span", null, dialog.updateName ? `Update ${dialog.updateName}` : "Add package"),
                React.createElement("button", { type: "button", className: "ps-mini-button", onClick: () => controller.closeAdminAddPackage() }, "✕")),
            React.createElement("div", { className: "ps-admin-add__body" },
                React.createElement("p", { className: "ps-admin-console__hint" },
                    "Packages can contain reusable skills, tools, MCP integrations, and authored agent workflows. No agent is required."),
                React.createElement("div", { className: "ps-admin-add__tabs" },
                    kinds.map(([kind, label]) => React.createElement("button", {
                        key: kind,
                        type: "button",
                        className: `ps-admin-add__tab${dialog.kind === kind ? " is-on" : ""}`,
                        onClick: () => controller.setAdminAddPackageField("kind", kind),
                    }, label))),
                isRepo
                    ? [
                        React.createElement("label", { key: "u", className: "ps-admin-add__field" }, "Link to plugin.json (or the folder containing it)",
                            React.createElement("input", {
                                value: dialog.repoUrl,
                                onChange: setField("repoUrl"),
                                placeholder: "https://github.com/org/repo/blob/main/my-agents/plugin.json",
                                autoFocus: true,
                                type: "url",
                                name: "agent-package-link",
                                autoComplete: "off",
                                spellCheck: false,
                                "data-1p-ignore": "true",
                                "data-lpignore": "true",
                                "data-bwignore": "true",
                            })),
                        React.createElement("div", { key: "h", className: "ps-admin-add__hint" },
                            "Paste the browser URL — branch and path are read from the link. The files are read "
                            + "by THIS BROWSER with your access (public GitHub needs nothing; Azure DevOps uses your "
                            + "signed-in account) and uploaded as a package artifact."),
                        React.createElement("label", { key: "t", className: "ps-admin-add__field" }, "PAT (only for private GitHub repos, or to override — used here, never stored)",
                            React.createElement("input", {
                                type: "password",
                                value: dialog.authToken,
                                onChange: setField("authToken"),
                                name: "agent-package-pat",
                                // "new-password" is what actually suppresses the
                                // saved-credential prompt; "off" is ignored for
                                // password inputs in Safari.
                                autoComplete: "new-password",
                                "data-1p-ignore": "true",
                                "data-lpignore": "true",
                                "data-bwignore": "true",
                            })),
                    ]
                    : React.createElement("label", { className: "ps-admin-add__field" }, "Package folder with plugin.json — the manifest (≤ 2 MB; node_modules skipped)",
                            React.createElement("input", { ref: folderRef, type: "file", webkitdirectory: "", directory: "", multiple: true })),
                React.createElement("div", { className: "ps-admin-add__scope" },
                    React.createElement("label", null,
                        React.createElement("input", { type: "radio", name: "pkg-scope", checked: dialog.scope === "shared", disabled: Boolean(dialog.updateName), onChange: () => controller.setAdminAddPackageField("scope", "shared") }),
                        " Shared — everyone can use it"),
                    React.createElement("label", null,
                        React.createElement("input", { type: "radio", name: "pkg-scope", checked: dialog.scope === "user", disabled: Boolean(dialog.updateName), onChange: () => controller.setAdminAddPackageField("scope", "user") }),
                        " User — only you see it")),
                dialog.updateName
                    ? React.createElement("p", { className: "ps-admin-console__hint" },
                        `Publishes a new version of ${dialog.updateName}. Its scope is unchanged — `
                        + "use Demote/Promote on the package to move it.")
                    : null,
                // The authoring guide, linked where someone actually needs it.
                // It is written to be handed to a coding assistant as-is, so
                // the URL is worth being able to copy out of the dialog.
                guideUrl
                    ? React.createElement("p", { className: "ps-admin-console__hint" },
                        "New to this? ",
                        React.createElement("a", {
                            href: guideUrl,
                            target: "_blank",
                            rel: "noreferrer noopener",
                        }, "How to build a package"),
                        " — a complete guide you can also hand straight to Claude or Copilot.")
                    : null,
                React.createElement("p", { className: "ps-admin-console__hint" },
                    "Same thing from a terminal: pilotswarm agents push ./my-agents --shared"),
                dialog.progress && !dialog.error
                    ? React.createElement("p", { className: "ps-admin-add__progress" }, dialog.progress)
                    : null,
                dialog.error
                    ? React.createElement("pre", { className: "ps-admin-add__error", role: "alert" }, dialog.error)
                    : null),
            React.createElement("div", { className: "ps-modal-footer" },
                React.createElement("button", { type: "button", className: "ps-mini-button", onClick: () => controller.closeAdminAddPackage(), disabled: dialog.submitting }, "Cancel"),
                React.createElement("button", { type: "submit", className: "ps-primary-button", disabled: dialog.submitting || reading },
                    reading
                        ? "Reading folder…"
                        : dialog.submitting
                            ? "Importing…"
                            : dialog.updateName ? "Import & update" : "Import & publish"))));
}

export function AdminWorkersPane({ controller, view, mobile = false }) {
    const workers = view.workers || {};
    const rows = workers.rows || [];
    const counts = workers.counts || {};
    // Liveness is heartbeat recency (~20s beats, 90s window): a static
    // snapshot rots into "0 live" while the pane sits open. Poll while
    // mounted; the host refreshes on `r`.
    React.useEffect(() => {
        const timer = window.setInterval(() => {
            void controller.refreshAdminWorkers();
        }, 25_000);
        return () => window.clearInterval(timer);
    }, [controller]);
    return React.createElement("div", { className: "ps-admin-detail ps-admin-workers" },
        React.createElement("div", { className: "ps-admin-workers__head" },
            React.createElement("h3", null, "Workers"),
            workers.summaryText
                ? React.createElement("span", { className: "ps-admin-workers__summary" },
                    `${workers.summaryText}${counts.pools > 1 ? ` · ${counts.pools} pools` : ""}${counts.draining ? ` · ${counts.draining} draining` : ""}`)
                : null,
            React.createElement("button", {
                type: "button",
                className: "ps-mini-button is-icon",
                onClick: () => controller.refreshAdminWorkers(),
                disabled: Boolean(workers.loading),
                title: workers.loading ? "Refreshing…" : "Refresh the worker list",
                "aria-label": "Refresh the worker list",
            }, React.createElement("svg", { viewBox: "0 0 20 20", width: 15, height: 15, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
                React.createElement("path", { d: "M16.2 8.2A6.4 6.4 0 0 0 4.6 6.4M3.8 11.8a6.4 6.4 0 0 0 11.6 1.8" }),
                React.createElement("path", { d: "M16.4 3.6v4.6h-4.6M3.6 16.4v-4.6h4.6" })))),
        workers.error
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, workers.error)
            : null,
        workers.empty
            ? React.createElement("p", { className: "ps-admin-console__hint" },
                "No workers registered. Workers appear here on their first heartbeat and self-prune after an hour of silence.")
            : mobile ? React.createElement("div", { className: "ps-admin-worker-cards" },
                [...rows].sort((left, right) => Number(right.live) - Number(left.live)).map(row =>
                    React.createElement("details", { key: row.id, className: "ps-admin-worker-card" },
                        React.createElement("summary", null,
                            React.createElement("span", { className: `ps-worker-dot${row.live ? " is-live" : ""}` }),
                            React.createElement("strong", null, row.id),
                            React.createElement("span", null, `${row.phase} · ${row.agoText}`)),
                        React.createElement("dl", null,
                            [["Pool", row.pool], ["Uptime", row.uptimeText], ["RSS", row.rssText], ["Sessions", row.sessions],
                                ["Loop p99", row.eventLoopText], ["Packages", row.pkgText], ["SDK", row.sdkVersion], ["Substrate", row.substrate]]
                                .map(([label, value]) => React.createElement(React.Fragment, { key: label },
                                    React.createElement("dt", null, label), React.createElement("dd", null, value ?? "—")))))))
            : React.createElement("div", { className: "ps-admin-workers__scroll" },
                React.createElement("table", { className: "ps-admin-workers__table" },
                    React.createElement("thead", null, React.createElement("tr", null,
                        ["Worker", "Pool", "Phase", "Heartbeat", "Uptime", "RSS", "Sessions", "Loop p99", "Packages", "SDK"]
                            .map((label) => React.createElement("th", { key: label }, label)))),
                    React.createElement("tbody", null, rows.map((row) => React.createElement("tr", {
                        key: row.id,
                        className: row.live ? "is-live" : "is-stale",
                    },
                        React.createElement("td", { className: "ps-admin-workers__id", title: row.owner ? `owner: ${row.owner}` : undefined },
                            React.createElement("span", { className: `ps-worker-dot${row.live ? " is-live" : ""}` }),
                            row.id,
                            row.substrate && row.substrate !== "kubernetes"
                                ? React.createElement("span", { className: "ps-admin-workers__substrate" }, row.substrate)
                                : null),
                        React.createElement("td", null, row.pool),
                        React.createElement("td", null,
                            React.createElement("span", { className: `ps-worker-phase is-${row.phase}` }, row.phase)),
                        React.createElement("td", null, row.agoText),
                        React.createElement("td", null, row.uptimeText ?? "—"),
                        React.createElement("td", null, row.rssText ?? "—"),
                        React.createElement("td", null, row.sessions ?? "—"),
                        React.createElement("td", null, row.eventLoopText ?? "—"),
                        React.createElement("td", { title: row.pkgEpoch != null ? `epoch ${row.pkgEpoch}` : undefined }, row.pkgText ?? "—"),
                        React.createElement("td", null, row.sdkVersion ?? "—")))))));
}

function splitFrontmatter(text) {
    const match = /^---\n([\s\S]*?)\n---\n?/.exec(text || "");
    if (!match) return { meta: null, body: text || "" };
    const rows = match[1].split("\n")
        .map((line) => /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line))
        .filter(Boolean)
        .map(([, key, value]) => ({ key, value }));
    if (rows.length === 0) return { meta: null, body: text || "" };
    return { meta: rows, body: (text || "").slice(match[0].length) };
}

function AdminWorkspacePreviewBody({ file, theme, MarkdownPreviewContent, renderHighlightedCode }) {
    const language = file.language || "text";
    const truncatedNote = file.truncated
        ? React.createElement("div", { className: "ps-admin-tree__hint" }, "… truncated preview")
        : null;
    if (language === "markdown" && MarkdownPreviewContent) {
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
            try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch { /* show as-is */ }
        }
        return React.createElement("div", { className: "ps-admin-ws__doc" },
            React.createElement("pre", { className: "ps-admin-ws__code lang-json" },
                React.createElement("code", null, renderHighlightedCode ? renderHighlightedCode(pretty, "json", theme) : pretty)),
            truncatedNote);
    }
    const raw = file.text || "";
    return React.createElement("div", { className: "ps-admin-ws__doc" },
        React.createElement("pre", { className: `ps-admin-ws__code lang-${language}` },
            React.createElement("code", null, renderHighlightedCode ? renderHighlightedCode(raw, language, theme) : raw)),
        truncatedNote);
}

export function AdminPackageWorkspacePane({ controller, view, layout = null, onLayout = null, mobile = false, previewOnly = false, onFile = null, MarkdownPreviewContent = null, renderHighlightedCode = null }) {
    const themeId = useControllerSelector(controller, (state) => state.ui.themeId);
    const theme = getTheme(themeId);
    const workspace = view.packages?.workspace;
    const paneRef = React.useRef(null);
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
                : React.createElement(AdminWorkspacePreviewBody, { file: workspace.file, theme, MarkdownPreviewContent, renderHighlightedCode }) : null)
            : React.createElement(React.Fragment, null,
                React.createElement("h3", null, "Files"),
                workspace.loading ? React.createElement("p", null, "Loading files…") : null,
                workspace.error ? React.createElement("p", { role: "alert" }, workspace.error) : null,
                workspace.treeRows.map((row) => React.createElement("button", { key: `${row.type}:${row.path}`, type: "button",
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
                    : React.createElement(AdminWorkspacePreviewBody, { file: workspace.file, theme, MarkdownPreviewContent, renderHighlightedCode }))
                : null));
}
