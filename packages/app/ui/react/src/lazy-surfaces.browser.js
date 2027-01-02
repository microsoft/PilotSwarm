import React from "react";

export class LazySurfaceErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { error: null };
    }

    static getDerivedStateFromError(error) {
        return { error: error || new Error("Failed to load view") };
    }

    render() {
        if (this.state.error) {
            const label = this.props.label || "view";
            return React.createElement(
                "div",
                {
                    className: "ps-lazy-error-banner",
                    role: "alert",
                    style: {
                        padding: "12px 16px",
                        margin: "8px",
                        borderRadius: "6px",
                        border: "1px solid var(--ps-border, #444)",
                        background: "var(--ps-panel-bg, #161b22)",
                        color: "var(--ps-text, #e6edf3)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "12px",
                        fontSize: "13px",
                    },
                },
                React.createElement(
                    "span",
                    null,
                    `Unable to load ${label}. A newer portal build may be available.`,
                ),
                React.createElement(
                    "button",
                    {
                        type: "button",
                        className: "ps-mini-button",
                        onClick: () => {
                            if (typeof window !== "undefined" && window.location) {
                                window.location.reload();
                            }
                        },
                    },
                    "Reload",
                ),
            );
        }
        return this.props.children;
    }
}

const RemoteWorkflowTab = React.lazy(() => import("./workflow-tab.js").then((m) => ({ default: m.WorkflowTab })));
const RemoteWorkspacePane = React.lazy(() => import("./workspace-pane.js").then((m) => ({ default: m.WorkspacePane })));
const RemoteMotdSplash = React.lazy(() => import("./motd.js").then((m) => ({ default: m.MotdSplash })));
const RemoteMotdAdminPanel = React.lazy(() => import("./motd.js").then((m) => ({ default: m.MotdAdminPanel })));
const RemoteFeatureFlagsPanel = React.lazy(() => import("./feature-flags-panel.js").then((m) => ({ default: m.FeatureFlagsPanel })));
const RemoteAdminAddPackageDialog = React.lazy(() => import("./admin-package-panes.js").then((m) => ({ default: m.AdminAddPackageDialog })));
const RemoteAdminPackageDetailPane = React.lazy(() => import("./admin-package-panes.js").then((m) => ({ default: m.AdminPackageDetailPane })));
const RemoteAdminPackageWorkspacePane = React.lazy(() => import("./admin-package-panes.js").then((m) => ({ default: m.AdminPackageWorkspacePane })));
const RemoteAdminWorkersPane = React.lazy(() => import("./admin-package-panes.js").then((m) => ({ default: m.AdminWorkersPane })));
const RemoteAdminModelProvidersSection = React.lazy(() => import("./admin-model-providers.js").then((m) => ({ default: m.AdminModelProvidersSection })));
const RemoteAdminToolsSandboxesPane = React.lazy(() => import("./tools-sandbox-admin.js").then((m) => ({ default: m.AdminToolsSandboxesPane })));
const RemoteSandboxTabPanel = React.lazy(() => import("./tools-sandbox-picker.js").then((m) => ({ default: m.SandboxTabPanel })));
const RemoteSessionSandboxSection = React.lazy(() => import("./tools-sandbox-restart.js").then((m) => ({ default: m.SessionSandboxSection })));
const RemoteAgentUsagePane = React.lazy(() => import("./usage-summary-panes.js").then((m) => ({ default: m.AgentUsagePane })));
const RemoteClusterSummaryPane = React.lazy(() => import("./usage-summary-panes.js").then((m) => ({ default: m.ClusterSummaryPane })));
const RemoteProviderDayChart = React.lazy(() => import("./provider-budget-detail.js").then((m) => ({ default: m.ProviderDayChart })));
const RemoteProviderSystemSpend = React.lazy(() => import("./provider-budget-detail.js").then((m) => ({ default: m.ProviderSystemSpend })));
const RemoteProviderBudgetView = React.lazy(() => import("./provider-budget-view.js").then((m) => ({ default: m.ProviderBudgetView })));
const RemoteWebhookPanel = React.lazy(() => import("./webhook-panel.js").then((m) => ({ default: m.WebhookPanel })));
const RemoteBudgetSheet = React.lazy(() => import("./budget-sheet.js").then((m) => ({ default: m.BudgetSheet })));
const RemoteSheetField = React.lazy(() => import("./budget-sheet.js").then((m) => ({ default: m.SheetField })));
const RemoteNativeTaskCard = React.lazy(() => import("./native-task-card.js").then((m) => ({ default: m.NativeTaskCard })));

export function WorkflowTab(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Workflow view" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteWorkflowTab, props)),
    );
}

export function WorkspacePane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Workspace view" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteWorkspacePane, props)),
    );
}

export function MotdSplash(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Announcement view" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteMotdSplash, props)),
    );
}

export function MotdAdminPanel(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Announcement settings" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteMotdAdminPanel, props)),
    );
}

export function FeatureFlagsPanel(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Feature flags" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteFeatureFlagsPanel, props)),
    );
}

export function AdminToolsSandboxesPane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Sandboxes" },
        React.createElement(
            React.Suspense,
            { fallback: React.createElement("div", { className: "ps-sandbox-detail__loading", role: "status" }, "Loading sandboxes…") },
            React.createElement(RemoteAdminToolsSandboxesPane, props),
        ),
    );
}

export function SandboxTabPanel(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Sandboxes" },
        React.createElement(
            React.Suspense,
            { fallback: React.createElement("div", { className: "ps-sandbox-detail__loading", role: "status" }, "Loading the sandboxes…") },
            React.createElement(RemoteSandboxTabPanel, props),
        ),
    );
}

export function SessionSandboxSection(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Sandbox" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteSessionSandboxSection, props)),
    );
}

export function AgentUsagePane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Agent usage" },
        React.createElement(
            React.Suspense,
            { fallback: null },
            React.createElement(RemoteAgentUsagePane, props),
        ),
    );
}

export function ClusterSummaryPane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Cluster summary" },
        React.createElement(
            React.Suspense,
            { fallback: null },
            React.createElement(RemoteClusterSummaryPane, props),
        ),
    );
}

export function ProviderDayChart(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Provider usage by day" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteProviderDayChart, props)),
    );
}

export function ProviderSystemSpend(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "System spend" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteProviderSystemSpend, props)),
    );
}

export function ProviderBudgetView(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Providers & Budgets" },
        React.createElement(
            React.Suspense,
            { fallback: React.createElement("div", { className: "ps-sandbox-detail__loading", role: "status" }, "Loading providers & budgets…") },
            React.createElement(RemoteProviderBudgetView, props),
        ),
    );
}

export function WebhookPanel(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Webhooks" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteWebhookPanel, props)),
    );
}

export function AdminAddPackageDialog(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Add package" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteAdminAddPackageDialog, props)),
    );
}

export function AdminPackageDetailPane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Package details" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteAdminPackageDetailPane, props)),
    );
}

export function AdminPackageWorkspacePane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Package workspace" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteAdminPackageWorkspacePane, props)),
    );
}

export function AdminWorkersPane(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Workers" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteAdminWorkersPane, props)),
    );
}

export function BudgetSheet(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Provider dialog" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteBudgetSheet, props)),
    );
}

export function SheetField(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Provider field" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteSheetField, props)),
    );
}

export function NativeTaskCard(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Native tasks" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteNativeTaskCard, props)),
    );
}

export function LazyAdminModelProvidersSection(props) {
    return React.createElement(
        LazySurfaceErrorBoundary,
        { label: "Model Providers" },
        React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteAdminModelProvidersSection, props)),
    );
}
