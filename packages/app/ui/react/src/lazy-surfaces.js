import React from "react";
import { WorkflowTab } from "./workflow-tab.js";
import { WorkspacePane } from "./workspace-pane.js";
import { MotdSplash, MotdAdminPanel } from "./motd.js";
import { FeatureFlagsPanel } from "./feature-flags-panel.js";
import { AdminAddPackageDialog, AdminPackageDetailPane, AdminPackageWorkspacePane, AdminWorkersPane } from "./admin-package-panes.js";
import { AdminModelProvidersSection as LazyAdminModelProvidersSection } from "./admin-model-providers.js";
import { AdminToolsSandboxesPane } from "./tools-sandbox-admin.js";
import { SandboxTabPanel } from "./tools-sandbox-picker.js";
import { SessionSandboxSection } from "./tools-sandbox-restart.js";
import { AgentUsagePane, ClusterSummaryPane } from "./usage-summary-panes.js";
import { ProviderDayChart, ProviderSystemSpend } from "./provider-budget-detail.js";
import { ProviderBudgetView } from "./provider-budget-view.js";
import { WebhookPanel } from "./webhook-panel.js";
import { BudgetSheet, SheetField } from "./budget-sheet.js";
import { NativeTaskCard } from "./native-task-card.js";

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
                { className: "ps-lazy-error-banner", role: "alert" },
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

// Synchronous Node/SSR entry: keeps renderToStaticMarkup unit tests deterministic.
// Vite browser builds alias this module to ./lazy-surfaces.browser.js.
export { AdminAddPackageDialog, AdminPackageDetailPane, AdminPackageWorkspacePane, AdminWorkersPane, LazyAdminModelProvidersSection, WorkflowTab, WorkspacePane, MotdSplash, MotdAdminPanel, FeatureFlagsPanel, ProviderDayChart, ProviderSystemSpend, WebhookPanel, AdminToolsSandboxesPane, SandboxTabPanel, SessionSandboxSection, AgentUsagePane, ClusterSummaryPane, ProviderBudgetView, BudgetSheet, SheetField, NativeTaskCard };
