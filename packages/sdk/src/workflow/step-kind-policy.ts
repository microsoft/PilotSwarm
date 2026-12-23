/**
 * Step-kind policy: which Workflow step kinds the deployment runs. One list for every identity: Workflow step kinds never
 * depend on the identity a session is bound to. PILOTSWARM_WORKFLOW_STEP_KINDS unset: every kind runs (other gates, such as
 * PILOTSWARM_WORKFLOW_SCRIPTS, still apply). It follows scripts-gate.ts: one variable, read at startup, a refusal in words
 * when a definition is saved, tested or started (WORKFLOW_STEP_KIND_NOT_ALLOWED), and the same check before each step
 * starts (runtime.ts), so an older definition or a changed setting cannot run a kind the deployment does not allow.
 *
 * Format: `default=<kind>[,<kind>...]`, for example `default=agent,script,decision,spawn`. Kinds are the steps that do
 * work: `agent`, `script`, `decision` and `spawn`. Control states (wait, approval, messaging, parallel, terminal) are not
 * governed. An empty list (`default=`) runs none. Any other value, a blank one included, is refused at startup
 * (WORKFLOW_STEP_KINDS_INVALID): a malformed policy never falls back to allowing everything. The retired mode names
 * managed and user are such values: they are refused, never read as `default`.
 *
 * Whether an owner-bound (Run-as-me) tree runs Workflows at all is its bound identity's declared policy.features.workflows
 * (identity-registry.ts; an identity that does not resolve declares nothing): when it is false, no governed step of such a
 * tree runs, whatever its kind. It is the same for every kind.
 *
 * Before any governed effect (workflowStepKindRefusal), a session bound to an identity the sealed registry does not list
 * is refused, with or without a policy: it backs up the startup store check.
 */
import { DEFAULT_IDENTITY_MODE, boundSessionIdentity, resolveSessionIdentityId, storedIdentityBinding, type SessionIdentity, type SessionIdentityMode } from "../identity-sessions.js";
import type { WorkflowIR } from "./compiler.js";
import { WorkflowStoreError } from "./store.js";
import { sessionIdentityFeatures } from "../identity-features.js";

export const WORKFLOW_STEP_KINDS_VARIABLE = "PILOTSWARM_WORKFLOW_STEP_KINDS";
export const WORKFLOW_STEP_KIND_NOT_ALLOWED = "WORKFLOW_STEP_KIND_NOT_ALLOWED";
export const WORKFLOW_STEP_KINDS_INVALID = "WORKFLOW_STEP_KINDS_INVALID";

export const WORKFLOW_STEP_KINDS = ["agent", "script", "decision", "spawn"] as const;
export type WorkflowStepKind = typeof WORKFLOW_STEP_KINDS[number];
/** The one mode the setting names: the list applies to every identity. */
export const WORKFLOW_STEP_KIND_MODES: readonly SessionIdentityMode[] = [DEFAULT_IDENTITY_MODE];
// The earlier mode name for regular sessions is refused as an unknown mode, as before.
const RETIRED_MODES = ["user"];

/** The deployment's step kinds: one list for every identity (null: every kind). */
export interface WorkflowStepKindPolicy {
    readonly kinds: ReadonlySet<WorkflowStepKind> | null;
}

/** The setting a refusal names when an owner-bound tree's identity does not declare Workflows. */
export const IDENTITY_WORKFLOWS_FEATURE_SETTING = "the identity's policy.features.workflows";

function invalid(detail: string): Error {
    const error = new Error(`${WORKFLOW_STEP_KINDS_VARIABLE} is malformed: ${detail} Expected default=<kind>[,<kind>...] `
        + `with kinds ${WORKFLOW_STEP_KINDS.join(", ")}; the list applies to every identity.`);
    (error as Error & { code: string }).code = WORKFLOW_STEP_KINDS_INVALID;
    return error;
}

/**
 * The policy in `raw`; null (no policy) only when unset. Throws WORKFLOW_STEP_KINDS_INVALID on anything malformed, a blank or
 * whitespace value included (a value set by mistake to nothing never allows every kind), and on a retired mode name.
 */
export function parseWorkflowStepKindPolicy(raw: string | null | undefined): WorkflowStepKindPolicy | null {
    if (raw === undefined || raw === null) return null;
    if (raw.trim() === "") throw invalid("the value is blank; unset the variable for no policy.");
    const entries = raw.split(";").map(entry => entry.trim());
    if (entries[entries.length - 1] === "") entries.pop();
    let kinds: Set<WorkflowStepKind> | null = null;
    for (const entry of entries) {
        const eq = entry.indexOf("=");
        if (eq < 0) throw invalid(`entry '${entry}' has no '='.`);
        const mode = entry.slice(0, eq).trim();
        if (RETIRED_MODES.includes(mode)) {
            throw invalid(`mode '${mode}' is retired: one default= list restricts every identity.`);
        }
        if (mode !== DEFAULT_IDENTITY_MODE) throw invalid(`unknown mode '${mode}'.`);
        if (kinds) throw invalid(`mode '${mode}' is named twice.`);
        kinds = new Set<WorkflowStepKind>();
        const list = entry.slice(eq + 1).trim();
        if (list !== "") {
            for (const item of list.split(",").map(kind => kind.trim())) {
                if (!(WORKFLOW_STEP_KINDS as readonly string[]).includes(item)) throw invalid(`unknown kind '${item}'.`);
                kinds.add(item as WorkflowStepKind);
            }
        }
    }
    if (!kinds) throw invalid("it names no list.");
    return { kinds };
}

/**
 * The deployment's policy: `raw` (PILOTSWARM_WORKFLOW_STEP_KINDS) for every identity. Throws WORKFLOW_STEP_KINDS_INVALID when
 * `raw` is malformed. Whether an owner-bound tree runs Workflows is its identity's declared policy, checked per session.
 */
export function deploymentStepKindPolicy(raw: string | null | undefined): WorkflowStepKindPolicy {
    return { kinds: parseWorkflowStepKindPolicy(raw)?.kinds ?? null };
}

/** The deployment's policy from `env` (deploymentStepKindPolicy). The worker, portal and MCP server read it here. */
export function workflowStepKindPolicyFromEnv(env: Record<string, string | undefined> = process.env): WorkflowStepKindPolicy {
    return deploymentStepKindPolicy(env[WORKFLOW_STEP_KINDS_VARIABLE]);
}

/** A management client's `workflowStepKinds` option from this process's settings (throws when malformed). */
export function workflowStepKindsOptionFromEnv(env: Record<string, string | undefined> = process.env): { workflowStepKinds: WorkflowStepKindPolicy } {
    return { workflowStepKinds: workflowStepKindPolicyFromEnv(env) };
}

/** A node's governed step kind, or null for a control state. */
export function workflowStepKindOf(node: { type?: unknown } | null | undefined): WorkflowStepKind | null {
    const type = node?.type;
    return (WORKFLOW_STEP_KINDS as readonly unknown[]).includes(type) ? type as WorkflowStepKind : null;
}

/** Whether the deployment's list runs `kind`. The same answer for every identity. */
export function workflowStepKindAllowed(policy: WorkflowStepKindPolicy | null | undefined, kind: WorkflowStepKind): boolean {
    return !policy?.kinds || policy.kinds.has(kind);
}

function stateList(nodes: readonly string[]): string {
    return nodes.slice(0, 5).join(", ") + (nodes.length > 5 ? `, and ${nodes.length - 5} more` : "");
}

/** The refusal's words: the kind and the setting. */
export function workflowStepKindRefusalText(kind: WorkflowStepKind, nodes: readonly string[]): string {
    return `${kind} steps are not allowed: the deployment's ${WORKFLOW_STEP_KINDS_VARIABLE} does not allow them `
        + `(state${nodes.length === 1 ? "" : "s"} ${stateList(nodes)}).`;
}

/** The refusal's words when an owner-bound tree's identity does not declare Workflows. */
export function userSessionWorkflowsOffText(kind: WorkflowStepKind, nodes: readonly string[]): string {
    return `${kind} steps are not allowed in this session: its identity does not declare Workflows (policy.features.workflows), `
        + `so its owner-bound tree runs no Workflow steps (state${nodes.length === 1 ? "" : "s"} ${stateList(nodes)}).`;
}

/** The first kind of `ir` the deployment's list does not run, with its states; null when every governed state is allowed. */
export function workflowStepKindViolation(policy: WorkflowStepKindPolicy | null | undefined,
    ir: Pick<WorkflowIR, "nodes"> | null | undefined): { kind: WorkflowStepKind; nodes: string[] } | null {
    if (!policy || !ir || typeof ir.nodes !== "object" || ir.nodes === null) return null;
    const refused = new Map<WorkflowStepKind, string[]>();
    for (const node of Object.values(ir.nodes)) {
        const kind = workflowStepKindOf(node);
        if (kind && !workflowStepKindAllowed(policy, kind)) refused.set(kind, [...(refused.get(kind) ?? []), String(node.id)]);
    }
    const first = [...refused.entries()][0];
    return first ? { kind: first[0], nodes: first[1] } : null;
}

/** The governed states of `ir`, by kind, in order: the first kind and its states; null when it has none. */
function firstGoverned(ir: Pick<WorkflowIR, "nodes"> | null | undefined): { kind: WorkflowStepKind; nodes: string[] } | null {
    if (!ir || typeof ir.nodes !== "object" || ir.nodes === null) return null;
    let found: { kind: WorkflowStepKind; nodes: string[] } | null = null;
    for (const node of Object.values(ir.nodes)) {
        const kind = workflowStepKindOf(node);
        if (!kind) continue;
        if (!found) found = { kind, nodes: [] };
        if (kind === found.kind) found.nodes.push(String(node.id));
    }
    return found;
}

type IdentityReader = { getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null> } | null | undefined;

/**
 * Whether a stored session identity may not run Workflows: its bound identity (name under its pin) is owner-bound and does
 * not declare them, or it does not resolve (it declares nothing). A resolved identity that is not owner-bound is not gated.
 */
function workflowsOff(identity: unknown): boolean {
    const bound = boundSessionIdentity(identity as SessionIdentity | null);
    if (bound && !bound.ownerBound) return false;
    return !sessionIdentityFeatures(identity as SessionIdentity | null).workflows;
}

/**
 * Whether `sessionId` is an owner-bound (Run-as-me) session whose identity does not declare Workflows: a catalog without
 * identity bindings, or a Workflow created with no parent (null), has none. An identity that does not resolve declares
 * nothing.
 */
async function ownerBoundWorkflowsOff(catalog: IdentityReader, sessionId: string | null): Promise<boolean> {
    if (typeof catalog?.getSessionIdentity !== "function" || sessionId === null) return false;
    if (!sessionId) return true;
    return workflowsOff(await catalog.getSessionIdentity(sessionId));
}

/** The setting a refusal of an unlisted identity names: the identity registry the deployment sealed at startup. */
export const WORKFLOW_IDENTITY_REGISTRY_SETTING = "the deployment's identity registry";

/**
 * The check before a governed step of `sessionId` starts its effect (Decision, script, spawn and agent; also on a resume or
 * a retry): null when it may run, else the setting that refuses and the words. First the registry: a session bound to an
 * identity the sealed registry does not list (a removed identity, or a mode that does not match its identity) is refused,
 * with or without a policy. Then, when owner-bound trees run no Workflows, an owner-bound (or unknown) session. Then the
 * deployment's list, the same for every identity. A failed lookup throws (the caller refuses).
 */
export async function workflowStepKindRefusal(policy: WorkflowStepKindPolicy | null | undefined,
    catalog: IdentityReader, sessionId: string | null, kind: WorkflowStepKind, nodes: readonly string[],
): Promise<{ setting: string; text: string } | null> {
    const lookup = typeof catalog?.getSessionIdentity === "function" && sessionId ? catalog : null;
    const identity = lookup ? await lookup.getSessionIdentity!(sessionId!) : undefined;
    const states = nodes.slice(0, 5).join(", ");
    if (identity) {
        let stored: unknown, storedMode: unknown;
        try { stored = (identity as { identity?: unknown }).identity; storedMode = (identity as { mode?: unknown }).mode; }
        catch { stored = undefined; storedMode = undefined; }
        const listed = typeof storedMode === "string" || storedMode === undefined
            ? resolveSessionIdentityId(typeof stored === "string" ? stored : null, typeof storedMode === "string" ? storedMode : null,
                storedIdentityBinding(identity))
            : null;
        if (!listed) {
            return { setting: WORKFLOW_IDENTITY_REGISTRY_SETTING, text: `${kind} steps are not allowed in this session: it is bound `
                + `to an identity this deployment's identity registry does not list, so nothing of it runs (states ${states}).` };
        }
    }
    if (!policy) return null;
    if (lookup && workflowsOff(identity)) {
        return { setting: IDENTITY_WORKFLOWS_FEATURE_SETTING, text: userSessionWorkflowsOffText(kind, nodes) };
    }
    if (workflowStepKindAllowed(policy, kind)) return null;
    return { setting: WORKFLOW_STEP_KINDS_VARIABLE, text: workflowStepKindRefusalText(kind, nodes) };
}

/**
 * Refuses (WORKFLOW_STEP_KIND_NOT_ALLOWED) a definition with a step kind the deployment does not run, or any governed step
 * when `sessionId` is an owner-bound session and owner-bound trees run no Workflows, before anything is written. A host
 * without a policy (`stepKinds` absent) does not refuse; the worker still checks each step.
 */
export async function requireWorkflowStepKinds(host: { stepKinds?: WorkflowStepKindPolicy | null; catalog?: IdentityReader },
    ir: Pick<WorkflowIR, "nodes"> | null | undefined, sessionId: string | null, when: "save" | "start" | "test" | "validate"): Promise<void> {
    if (!host.stepKinds) return;
    const tail = when === "save" ? " Nothing was saved." : when === "test" ? " Nothing was tested." : when === "start" ? " Nothing was started." : "";
    const governed = firstGoverned(ir);
    if (governed && await ownerBoundWorkflowsOff(host.catalog, sessionId)) {
        throw new WorkflowStoreError(WORKFLOW_STEP_KIND_NOT_ALLOWED, userSessionWorkflowsOffText(governed.kind, governed.nodes) + tail,
            { kind: governed.kind, states: governed.nodes, setting: IDENTITY_WORKFLOWS_FEATURE_SETTING });
    }
    const violation = workflowStepKindViolation(host.stepKinds, ir);
    if (!violation) return;
    throw new WorkflowStoreError(WORKFLOW_STEP_KIND_NOT_ALLOWED, workflowStepKindRefusalText(violation.kind, violation.nodes) + tail,
        { kind: violation.kind, states: violation.nodes, setting: WORKFLOW_STEP_KINDS_VARIABLE });
}
