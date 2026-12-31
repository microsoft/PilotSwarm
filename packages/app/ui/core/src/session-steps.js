/**
 * The steps of the create-session dialog: model, reasoning effort, context window, and the last dialog (agent and sandbox).
 * "Switch model" uses the first three. A step keeps the one before it (`modal.back`), so Back asks nothing again, and
 * `modal.kept` has what the person chose in the steps after this one.
 */
const FIRST_STEPS = new Set(["modelPicker", "reasoningEffortPicker", "contextTierPicker"]);

/** What the next step takes over from the one on the screen, which is null when the next one is the first. */
export function fromStep(modal) {
    return FIRST_STEPS.has(modal?.type) ? { back: modal, ...(modal.kept ? { kept: modal.kept } : {}) } : null;
}

/** The step before, with its choice selected, or null in the first one. */
export function stepBefore(modal) {
    if (!modal?.back) return null;
    const { back, kept, ...step } = modal;
    const chosen = step.items?.[step.selectedIndex || 0]?.id;
    const choice = { reasoningEffortPicker: { reasoningEffort: chosen }, contextTierPicker: { contextTier: chosen }, sessionAgentPicker: { dialog: step } }[step.type];
    return { ...back, kept: { ...kept, ...choice } };
}

/** Whether another step follows. A step that a model does not have is skipped. */
export function hasNextStep(modal) {
    if (!FIRST_STEPS.has(modal?.type)) return false;
    if (modal.sessionOptions?.mode !== "switchModel") return true;
    const model = modal.type === "modelPicker" ? modal.items?.[modal.selectedIndex || 0] : modal.modelItem;
    const hasTiers = model?.supportedContextTiers?.length > 0;
    return modal.type === "modelPicker" ? hasTiers || model?.supportedReasoningEfforts?.length > 0 : modal.type === "reasoningEffortPicker" && hasTiers;
}
