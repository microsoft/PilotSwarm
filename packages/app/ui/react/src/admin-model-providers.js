import React from "react";
import { Segmented } from "./segmented.js";
import { providerDeleteConfirmText } from "../../core/src/controller.js";

function adminDefaultModel(defaultView) {
    return defaultView?.configured?.model || "";
}

function DefaultTrashGlyph() {
    return React.createElement("svg", {
        viewBox: "0 0 24 24",
        width: 16,
        height: 16,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.8,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
    },
    React.createElement("path", { d: "M3 6h18" }),
    React.createElement("path", { d: "M8 6V4h8v2" }),
    React.createElement("path", { d: "M19 6l-1 15H6L5 6" }),
    React.createElement("path", { d: "M10 11v5" }),
    React.createElement("path", { d: "M14 11v5" }));
}

function FallbackIconButton({ icon, label, onClick, disabled = false, className = "ps-mini-button" }) {
    return React.createElement("button", {
        type: "button",
        className,
        disabled,
        title: label,
        "aria-label": label,
        onClick,
    }, icon);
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

function AdminProviderRows({ providers, isAdmin, personal, busy, onSystemUse, onUpdate, onDelete, IconButtonComponent = FallbackIconButton }) {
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
            (personal || isAdmin) && !provider.usesWorkloadIdentity ? React.createElement("button", {
                type: "button",
                className: "ps-mini-button",
                "aria-label": `Update key for ${provider.name}`,
                title: `Update key for ${provider.name}`,
                disabled: busy,
                onClick: () => onUpdate(provider),
            }, "Update key") : null,
            React.createElement(IconButtonComponent, {
                icon: React.createElement(DefaultTrashGlyph),
                label: `Delete ${provider.name}`,
                className: "ps-mini-button is-danger",
                disabled: busy,
                onClick: () => onDelete(provider),
            })))));
}

export function AdminModelProvidersSection({ controller, view, onAddPersonal, onAddShared, onUpdatePersonal, sheetOpen = false, mobile = false, IconButtonComponent = FallbackIconButton }) {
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
        React.createElement(IconButtonComponent, {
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
                IconButtonComponent,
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
                onUpdate: onUpdatePersonal,
                IconButtonComponent,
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
            label: "Provider scope", onChange: (page) => controller.setAdminModelProviderPage(page),
            options: [{ value: "mine", label: "My" }, { value: "shared", label: "Shared" }] }) : null,
        providers.error || (providers.mutation?.error && !sheetOpen)
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" },
                (!sheetOpen && providers.mutation?.error) || providers.error)
            : null,
        !providers.error && !providers.mutation?.error && providers.mutation?.notice
            ? React.createElement("p", { className: "ps-admin-console__hint", role: "status" }, providers.mutation.notice)
            : null,
        sharedPage ? sharedProvidersPage : myPage);
}
