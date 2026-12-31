/**
 * Whether the scripts of a Workflow can run where its session runs its tools. A Workflow has the sandbox kind of the session
 * that starts it: its own new sandbox for Dedicated, the same one for Shared. A sandbox whose version runs no scripts would
 * fail the Workflow at its first script, so each Start asks here before anything is written.
 */
import type { SessionCatalog } from "../cms.js";
import { isToolsSandboxError, isToolsSandboxProviderError, type ToolsSandboxProvider } from "../tools-sandbox.js";
import type { WorkflowIR } from "./compiler.js";
import { workflowScriptNodes } from "./scripts-gate.js";
import { WorkflowStoreError } from "./store.js";

export const WORKFLOW_SCRIPTS_NOT_IN_SANDBOX = "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX";
export const WORKFLOW_SANDBOX_UNKNOWN = "WORKFLOW_SANDBOX_UNKNOWN";

/**
 * Asked for a session: a Workflow that it starts (`child`), or a Workflow that exists (`own`). False: its scripts cannot run.
 * True: they can, on the Worker or in the sandbox. Null: this host does not know, and the script step answers as it runs.
 */
export type WorkflowSandboxScripts = (sessionId: string, workflow: "child" | "own") => Promise<boolean | null>;

export function createWorkflowSandboxScripts(deps: {
    catalog: Partial<Pick<SessionCatalog, "requireSessionSandboxBinding" | "getToolsSandbox">>;
    provider: (providerId: string) => ToolsSandboxProvider | null | undefined;
}): WorkflowSandboxScripts {
    const { catalog } = deps;
    return async (sessionId, workflow) => {
        if (!catalog.requireSessionSandboxBinding || !catalog.getToolsSandbox) return null;
        try {
            const bound = await catalog.requireSessionSandboxBinding(sessionId);
            if (bound.kind === "null") return true;
            const sandbox = await catalog.getToolsSandbox(bound.sandboxId!);
            const provider = sandbox && deps.provider(sandbox.providerId);
            if (!sandbox || !provider) return null;
            const { resolveToolsSandboxExecutorCapabilities } = await import("../worker.js");
            // A new Dedicated sandbox starts with the current version of its profile, whatever the sandbox of the parent runs now.
            const isNew = workflow === "child" && bound.kind === "dedicated";
            return (await resolveToolsSandboxExecutorCapabilities(provider,
                isNew ? { ...sandbox, sandboxId: null, allocationId: null } : sandbox)).supportsScripts === true;
        } catch (error) {
            if (isToolsSandboxError(error) || isToolsSandboxProviderError(error)) return null;
            throw error;
        }
    };
}

/**
 * Refuses a definition with scripts for a session whose sandbox cannot run them. A definition without scripts asks nothing, and
 * so does a session whose tools run on the Worker, when the caller knows it (`kind`).
 */
export async function requireWorkflowSandboxScripts(
    host: { sandboxScripts?: WorkflowSandboxScripts },
    ir: Pick<WorkflowIR, "nodes"> | null | undefined,
    session: { id: string | null | undefined; workflow: "child" | "own"; kind?: "null" | "dedicated" | "shared" },
    { paused }: { /** The run is paused. To go on, it needs a sure answer: a host that does not know refuses too. */ paused?: "asks" | "goes on" } = {},
): Promise<void> {
    if (!session.id || session.kind === "null") return;
    const scripts = workflowScriptNodes(ir);
    if (scripts.length === 0) return;
    const can = host.sandboxScripts ? await host.sandboxScripts(session.id, session.workflow) : null;
    if (can === true || (can === null && !(paused === "goes on" && session.kind))) return;
    if (can === null) {
        throw new WorkflowStoreError(WORKFLOW_SANDBOX_UNKNOWN, "The sandbox of this Workflow gives no answer now, so it is not known if it can run the scripts. "
            + "The run stays paused. Try again when the sandbox answers.", { scriptNodes: scripts });
    }
    const steps = `the script step${scripts.length === 1 ? "" : "s"} of this Workflow (${scripts.slice(0, 5).join(", ")}${scripts.length > 5 ? `, and ${scripts.length - 5} more` : ""})`;
    throw new WorkflowStoreError(WORKFLOW_SCRIPTS_NOT_IN_SANDBOX, paused
        ? `The sandbox of this Workflow cannot run scripts now, so it cannot run ${steps}. The run stays paused. It can go on when the profile of its sandbox runs scripts again.`
        : `The sandbox of this session cannot run scripts. Nothing was started. To run ${steps}, use a session with its tools on the Worker.`, { scriptNodes: scripts });
}
