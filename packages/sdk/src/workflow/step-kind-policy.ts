/**
 * Step-kind policy (SI-28): which Workflow step kinds a session mode may run, set by the deployment. Regular sessions
 * (`managed`) follow PILOTSWARM_WORKFLOW_STEP_KINDS: unset, every kind runs (other gates, such as
 * PILOTSWARM_WORKFLOW_SCRIPTS, still apply). Run-as-me sessions (`user`) follow PILOTSWARM_USER_SESSION_WORKFLOWS and
 * PILOTSWARM_USER_SESSION_STEP_KINDS (user-session-settings.ts): no kind when Workflows are off, else the listed kinds.
 * The deployment's policy (deploymentStepKindPolicy) therefore always limits `user`, and PILOTSWARM_WORKFLOW_STEP_KINDS
 * may not name it. It follows scripts-gate.ts: one variable, read at startup, a refusal in words
 * when a definition is saved, tested or started (WORKFLOW_STEP_KIND_NOT_ALLOWED), and the same check before each step
 * starts (runtime.ts), so an older definition or a session whose mode changed cannot run a kind its mode does not allow.
 *
 * Format: `<mode>=<kind>[,<kind>...]` entries separated by `;`, for example `managed=agent,script,decision,spawn;user=script`.
 * Modes are the session identity modes (`managed`: a regular session; `user`: a Run-as-me session). Kinds are the steps that
 * do work: `agent`, `script`, `decision` and `spawn`. Control states (wait, approval, messaging, parallel, terminal) are
 * not governed. A mode the value does not name runs every kind; an empty list (`user=`) runs none. Any other value, a blank
 * one included, is refused at startup (WORKFLOW_STEP_KINDS_INVALID): a malformed policy never falls back to allowing everything.
 */
import type { SessionIdentity, SessionIdentityMode } from "../identity-sessions.js";
import type { WorkflowIR } from "./compiler.js";
import { WorkflowStoreError } from "./store.js";
import { USER_SESSION_SETTING_VARIABLES, userSessionSettings, type UserSessionSettings } from "../user-session-settings.js";

export const WORKFLOW_STEP_KINDS_VARIABLE = "PILOTSWARM_WORKFLOW_STEP_KINDS";
export const WORKFLOW_STEP_KIND_NOT_ALLOWED = "WORKFLOW_STEP_KIND_NOT_ALLOWED";
export const WORKFLOW_STEP_KINDS_INVALID = "WORKFLOW_STEP_KINDS_INVALID";

export const WORKFLOW_STEP_KINDS = ["agent", "script", "decision", "spawn"] as const;
export type WorkflowStepKind = typeof WORKFLOW_STEP_KINDS[number];
export const WORKFLOW_STEP_KIND_MODES: readonly SessionIdentityMode[] = ["managed", "user"];

/** The allowed kinds of each mode the setting names; a mode it does not name allows every kind. */
export interface WorkflowStepKindPolicy {
    readonly modes: Readonly<Partial<Record<SessionIdentityMode, ReadonlySet<WorkflowStepKind>>>>;
}

const MODE_WORDS: Record<SessionIdentityMode, string> = { managed: "regular", user: "Run-as-me" };

function invalid(detail: string): Error {
    const error = new Error(`${WORKFLOW_STEP_KINDS_VARIABLE} is malformed: ${detail} Expected <mode>=<kind>[,<kind>...] entries `
        + `separated by ';', with modes ${WORKFLOW_STEP_KIND_MODES.join(", ")} and kinds ${WORKFLOW_STEP_KINDS.join(", ")}.`);
    (error as Error & { code: string }).code = WORKFLOW_STEP_KINDS_INVALID;
    return error;
}

/**
 * The policy in `raw`; null (no policy) only when unset. Throws WORKFLOW_STEP_KINDS_INVALID on anything malformed, a blank or
 * whitespace value included (SEC-SI28-002: a value set by mistake to nothing never allows every kind).
 */
export function parseWorkflowStepKindPolicy(raw: string | null | undefined): WorkflowStepKindPolicy | null {
    if (raw === undefined || raw === null) return null;
    if (raw.trim() === "") throw invalid("the value is blank; unset the variable for no policy.");
    const modes: Partial<Record<SessionIdentityMode, ReadonlySet<WorkflowStepKind>>> = {};
    const entries = raw.split(";").map(entry => entry.trim());
    if (entries[entries.length - 1] === "") entries.pop();
    for (const entry of entries) {
        const eq = entry.indexOf("=");
        if (eq < 0) throw invalid(`entry '${entry}' has no '='.`);
        const mode = entry.slice(0, eq).trim();
        if (!(WORKFLOW_STEP_KIND_MODES as readonly string[]).includes(mode)) throw invalid(`unknown mode '${mode}'.`);
        if (modes[mode as SessionIdentityMode]) throw invalid(`mode '${mode}' is named twice.`);
        const list = entry.slice(eq + 1).trim();
        const kinds = new Set<WorkflowStepKind>();
        if (list !== "") {
            for (const item of list.split(",").map(kind => kind.trim())) {
                if (!(WORKFLOW_STEP_KINDS as readonly string[]).includes(item)) throw invalid(`unknown kind '${item}' for mode '${mode}'.`);
                kinds.add(item as WorkflowStepKind);
            }
        }
        modes[mode as SessionIdentityMode] = kinds;
    }
    return { modes };
}

/**
 * The deployment's policy: `raw` (PILOTSWARM_WORKFLOW_STEP_KINDS) for regular sessions, and the user-session settings for
 * Run-as-me sessions. Throws WORKFLOW_STEP_KINDS_INVALID when `raw` is malformed or names the `user` mode.
 */
export function deploymentStepKindPolicy(raw: string | null | undefined,
    settings: Pick<UserSessionSettings, "workflows" | "stepKinds"> = userSessionSettings()): WorkflowStepKindPolicy {
    const parsed = parseWorkflowStepKindPolicy(raw);
    if (parsed?.modes.user) {
        throw invalid(`mode 'user' is not set here; Run-as-me step kinds are set by ${USER_SESSION_SETTING_VARIABLES.workflows} `
            + `and ${USER_SESSION_SETTING_VARIABLES.stepKinds}.`);
    }
    const user = new Set<WorkflowStepKind>(settings.workflows ? settings.stepKinds : []);
    return { modes: { ...(parsed?.modes ?? {}), user } };
}

/** The deployment's policy from `env` (deploymentStepKindPolicy). The worker, portal and MCP server read it here. */
export function workflowStepKindPolicyFromEnv(env: Record<string, string | undefined> = process.env,
    settings?: Pick<UserSessionSettings, "workflows" | "stepKinds">): WorkflowStepKindPolicy {
    return deploymentStepKindPolicy(env[WORKFLOW_STEP_KINDS_VARIABLE], settings);
}

/** A management client's `workflowStepKinds` option from this process's settings (throws when malformed). */
export function workflowStepKindsOptionFromEnv(env: Record<string, string | undefined> = process.env,
    settings?: Pick<UserSessionSettings, "workflows" | "stepKinds">): { workflowStepKinds: WorkflowStepKindPolicy } {
    return { workflowStepKinds: workflowStepKindPolicyFromEnv(env, settings) };
}

/** A node's governed step kind, or null for a control state. */
export function workflowStepKindOf(node: { type?: unknown } | null | undefined): WorkflowStepKind | null {
    const type = node?.type;
    return (WORKFLOW_STEP_KINDS as readonly unknown[]).includes(type) ? type as WorkflowStepKind : null;
}

/**
 * Whether `kind` may run in `mode`. A null mode (the session's identity is not known) allows only a kind every mode allows,
 * so an unknown identity never gets more than the strictest mode.
 */
export function workflowStepKindAllowed(policy: WorkflowStepKindPolicy | null | undefined, mode: SessionIdentityMode | null, kind: WorkflowStepKind): boolean {
    if (!policy) return true;
    const modes = mode ? [mode] : WORKFLOW_STEP_KIND_MODES;
    return modes.every(each => policy.modes[each]?.has(kind) ?? true);
}

/** The refusal's words: the kind, the mode, the setting. */
export function workflowStepKindRefusalText(kind: WorkflowStepKind, mode: SessionIdentityMode | null, nodes: readonly string[]): string {
    const where = mode ? `a ${MODE_WORDS[mode]} session (mode ${mode})` : "a session whose identity mode is not known";
    const list = nodes.slice(0, 5).join(", ") + (nodes.length > 5 ? `, and ${nodes.length - 5} more` : "");
    const setting = mode === "user" ? `${USER_SESSION_SETTING_VARIABLES.workflows} and ${USER_SESSION_SETTING_VARIABLES.stepKinds} do`
        : `${WORKFLOW_STEP_KINDS_VARIABLE} does`;
    return `${kind} steps are not allowed in ${where}: the deployment's ${setting} not allow them `
        + `(state${nodes.length === 1 ? "" : "s"} ${list}).`;
}

/** The first kind of `ir` that `mode` may not run, with its states; null when every governed state is allowed. */
export function workflowStepKindViolation(policy: WorkflowStepKindPolicy | null | undefined, mode: SessionIdentityMode | null,
    ir: Pick<WorkflowIR, "nodes"> | null | undefined): { kind: WorkflowStepKind; nodes: string[] } | null {
    if (!policy || !ir || typeof ir.nodes !== "object" || ir.nodes === null) return null;
    const refused = new Map<WorkflowStepKind, string[]>();
    for (const node of Object.values(ir.nodes)) {
        const kind = workflowStepKindOf(node);
        if (kind && !workflowStepKindAllowed(policy, mode, kind)) refused.set(kind, [...(refused.get(kind) ?? []), String(node.id)]);
    }
    const first = [...refused.entries()][0];
    return first ? { kind: first[0], nodes: first[1] } : null;
}

type IdentityReader = { getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null> } | null | undefined;

/**
 * A session's identity mode for the policy: a catalog without identity bindings has only regular sessions (managed), and so
 * does a Workflow created with no parent session (sessionId null: the catalog creates it managed). A session the catalog
 * has no mode for is null (unknown, held to the strictest mode).
 */
export async function workflowStepKindModeOf(catalog: IdentityReader, sessionId: string | null): Promise<SessionIdentityMode | null> {
    if (typeof catalog?.getSessionIdentity !== "function" || sessionId === null) return "managed";
    if (!sessionId) return null;
    return (await catalog.getSessionIdentity(sessionId))?.mode ?? null;
}

/**
 * Refuses (WORKFLOW_STEP_KIND_NOT_ALLOWED) a definition with a step kind the mode of `sessionId` may not run, before
 * anything is written. A host without a policy (`stepKinds` absent) does not refuse; the worker still checks each step.
 */
export async function requireWorkflowStepKinds(host: { stepKinds?: WorkflowStepKindPolicy | null; catalog?: IdentityReader },
    ir: Pick<WorkflowIR, "nodes"> | null | undefined, sessionId: string | null, when: "save" | "start" | "test" | "validate"): Promise<void> {
    if (!host.stepKinds) return;
    const mode = await workflowStepKindModeOf(host.catalog, sessionId);
    const violation = workflowStepKindViolation(host.stepKinds, mode, ir);
    if (!violation) return;
    const tail = when === "save" ? " Nothing was saved." : when === "test" ? " Nothing was tested." : when === "start" ? " Nothing was started." : "";
    throw new WorkflowStoreError(WORKFLOW_STEP_KIND_NOT_ALLOWED, workflowStepKindRefusalText(violation.kind, mode, violation.nodes) + tail,
        { kind: violation.kind, mode, states: violation.nodes, setting: WORKFLOW_STEP_KINDS_VARIABLE });
}

