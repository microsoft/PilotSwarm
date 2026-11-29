import { WorkflowTab } from "./workflow-tab.js";
import { WorkspacePane } from "./workspace-pane.js";
import { MotdSplash, MotdAdminPanel } from "./motd.js";
import { FeatureFlagsPanel } from "./feature-flags-panel.js";

// Synchronous Node/SSR entry: keeps renderToStaticMarkup unit tests deterministic.
// Vite browser builds alias this module to ./lazy-surfaces.browser.js.
export { WorkflowTab, WorkspacePane, MotdSplash, MotdAdminPanel, FeatureFlagsPanel };
