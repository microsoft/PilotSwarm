import React from "react";

const RemoteWorkflowTab = React.lazy(() => import("./workflow-tab.js").then((m) => ({ default: m.WorkflowTab })));
const RemoteWorkspacePane = React.lazy(() => import("./workspace-pane.js").then((m) => ({ default: m.WorkspacePane })));
const RemoteMotdSplash = React.lazy(() => import("./motd.js").then((m) => ({ default: m.MotdSplash })));
const RemoteMotdAdminPanel = React.lazy(() => import("./motd.js").then((m) => ({ default: m.MotdAdminPanel })));
const RemoteFeatureFlagsPanel = React.lazy(() => import("./feature-flags-panel.js").then((m) => ({ default: m.FeatureFlagsPanel })));

export function WorkflowTab(props) {
    return React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteWorkflowTab, props));
}

export function WorkspacePane(props) {
    return React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteWorkspacePane, props));
}

export function MotdSplash(props) {
    return React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteMotdSplash, props));
}

export function MotdAdminPanel(props) {
    return React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteMotdAdminPanel, props));
}

export function FeatureFlagsPanel(props) {
    return React.createElement(React.Suspense, { fallback: null }, React.createElement(RemoteFeatureFlagsPanel, props));
}
