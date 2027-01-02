import type { WorkflowIR } from "./compiler.js";
import { INTAKE_MAX_TEXT_BYTES } from "./intake.js";
import type { JsonObject } from "./json.js";
import { workflowRuntimeSender, workflowUpdateHeader, workflowUpdateMessage, workflowUpdateToken, promptSafeJson } from "./parent-messages.js";
import { scriptToolRequirements } from "./script-analysis.js";
import { compareWorkflowTool, workflowAgentStepBinding, workflowToolAliases, type WorkflowToolBinding, type WorkflowToolChange } from "./tool-policy.js";

export function describeToolChanges(ir: WorkflowIR, stateId: string, binding: WorkflowToolBinding, changes: WorkflowToolChange[]): JsonObject {
    const scripts = Object.values(ir.nodes).flatMap(node =>
        node.type === "script" ? [{ id: node.id, ...scriptToolRequirements(node.source) }] : []);
    return {
        stateId, removed: changes.filter(item => item.kind === "removed").map(item => item.tool),
        changes: changes.map(change => {
            const grant = binding.tools.find(item => item.name === change.tool);
            const aliases = grant ? workflowToolAliases(grant) : [change.tool];
            const uses = scripts.filter(script => script.tools.some(tool => aliases.includes(tool))).map(script => script.id);
            for (const node of Object.values(ir.nodes)) {
                if (node.type === "agent" && node.requiredTools?.some(name => aliases.includes(name))) uses.push(node.id);
            }
            const possible = Object.keys(binding.agentStepBindings ?? {}).filter(id =>
                workflowAgentStepBinding(binding, id).tools.some(tool => tool.name === change.tool));
            return { ...change, steps: [...new Set([...(change === changes[0] ? [stateId] : []), ...uses])],
                possibleSteps: [...possible, ...scripts.filter(script => script.dynamic || script.unchecked).map(script => script.id)] };
        }),
    };
}

export function changedGrants(before: WorkflowToolBinding, after: WorkflowToolBinding): JsonObject[] {
    const changes: JsonObject[] = [];
    const grantOf = (binding: WorkflowToolBinding, stateId: string | null) => stateId === null ? binding
        : binding.agentStepBindings?.[stateId] && workflowAgentStepBinding(binding, stateId);
    for (const stateId of [null, ...new Set([...Object.keys(before.agentStepBindings ?? {}), ...Object.keys(after.agentStepBindings ?? {})])]) {
        const prior = grantOf(before, stateId), next = grantOf(after, stateId);
        const names = new Set([...(prior?.tools ?? []), ...(next?.tools ?? [])].map(tool => tool.name));
        for (const tool of names) {
            const old = prior?.tools.find(item => item.name === tool);
            const current = next?.tools.find(item => item.name === tool);
            const change = old ? compareWorkflowTool(old, current) : { kind: "added" };
            if (change || prior?.toolSources?.[tool] !== next?.toolSources?.[tool]) {
                changes.push({ stateId, tool, kind: change?.kind ?? "provider", before: old?.schemaHash ?? null,
                    after: current?.schemaHash ?? null, from: prior?.toolSources?.[tool] ?? null, to: next?.toolSources?.[tool] ?? null });
            }
        }
    }
    return changes;
}

export function toolChangeNotice(workflowId: string, runId: string, executionId: string, details: JsonObject, readmitted = false) {
    const sender = workflowRuntimeSender("tools_changed");
    const clientMessageId = `workflow-tools:${executionId}`;
    const header = workflowUpdateHeader({ from: workflowId, run: runId, type: "tools_changed",
        fields: [["state", details.stateId], ["pause", executionId]] });
    const warning = "A tool changed. Readmission repeats the step from its start, including earlier calls and side effects. "
        + (readmitted ? "This pause was already readmitted. No action is needed for this notice."
            : "Check that this pause is still active. If behavior is unchanged, call update_workflow readmit with pause_id and reason. "
                + "If behavior changes, use readmit with needs_owner: true to keep the run paused. Explain the change and proposed action. "
                + `Tell the owner to reply exactly "approve readmit ${workflowUpdateToken(executionId)}" or choose Readmit in the portal. `
                + "For chat approval, call readmit without needs_owner in the turn that receives that exact owner reply.");
    const read = { workflow_id: workflowId, run_id: runId, execution_id: executionId };
    const full = workflowUpdateMessage(header, warning, promptSafeJson({ ...details, pauseId: executionId, read }));
    // queue.ts measures the stored array, not the prompt or its unescaped UTF-16 length.
    const item = { kind: "prompt", prompt: full, bootstrap: false, clientMessageIds: [clientMessageId], sender };
    const prompt = Buffer.byteLength(JSON.stringify([item]), "utf8") <= INTAKE_MAX_TEXT_BYTES ? full
        : workflowUpdateMessage(header, `${warning} The full comparison exceeds the queue limit. Use read_workflow with the supplied arguments.`,
            promptSafeJson({ stateId: details.stateId, pauseId: executionId, read }));
    return { sender, clientMessageId, prompt };
}
