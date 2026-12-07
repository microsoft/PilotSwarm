/**
 * WF-SCRIPT-TOOLS (design rev 3): a Workflow script step in a Run-as-me tree calls an owner-token tool (first, ado_rest).
 *
 * The call runs on the host, through openIdentityOwnerTokenTool, the one entry point agent steps use too; the script
 * gets only the result on its fd 4 channel. The token never enters the sandbox. Every call, in this order:
 *   1. allowlist: the tool is a brokered owner-token tool and the root definition declares it in scriptTools;
 *   2. identity: the Workflow session and its parent are Run-as-me sessions of one identity and one root
 *      (identityTreePermits), and both match what the first call bound; anything else, or an as-cluster session on
 *      either side, fails closed (IDENTITY_TREE_MISMATCH) before any executor or tool binding is opened;
 *   3. consent: the owner's current approval of this tree, Workflow session, revision, IR hash and tool (deps.consent),
 *      read right before dispatch and void after any revoke of the tree or the owner; the owner
 *      is never asked (interactive false). Without a consent source, an approval, or a cached token the call answers
 *      IDENTITY_GRANT_REQUIRED;
 *   4. audit: an attempt row is written before dispatch; if it cannot be written nothing is sent. A refusal after the
 *      allowlist check is recorded too (best effort: a refusal sends nothing either way);
 *   5. dispatch through the entry point with a send gate: after the token's checks and immediately before sending, the
 *      trusted fetch reads the exact approval again (a withdrawal or revoke sends nothing, IDENTITY_GRANT_REQUIRED) and
 *      checks the run's stop signal (IDENTITY_SCRIPT_STOPPED). The audit row is then settled; a request that left but was
 *      never answered is IDENTITY_OUTCOME_UNKNOWN, never a definite failure. The script sees the result, or fixed coded text.
 * Run, step and session come from the host, never from the script's arguments.
 */
import { identityTreePermits } from "./authority.js";
import { IDENTITY_TOOL_DENIED, scriptToolError } from "./script-sandbox.js";
import { IdentitySessionError, openIdentityOwnerTokenTool, type IdentitySendGate, type SessionIdentity } from "../identity-sessions.js";
import { IDENTITY_SCRIPT_STOPPED } from "../identity-ado-tools.js";
import { IDENTITY_GRANT_REQUIRED } from "../identity-token-broker.js";
import { identityScriptOutcome, type IdentityScriptGrantKey, type IdentityScriptToolStore } from "./identity-script-store.js";

export const IDENTITY_TREE_MISMATCH = "IDENTITY_TREE_MISMATCH";
export const IDENTITY_TOOL_NOT_DECLARED = "IDENTITY_TOOL_NOT_DECLARED";
export const IDENTITY_AUDIT_UNAVAILABLE = "IDENTITY_AUDIT_UNAVAILABLE";
/** The request left the host but no answer came back: the service may have acted on it. */
export const IDENTITY_OUTCOME_UNKNOWN = "IDENTITY_OUTCOME_UNKNOWN";

/** Owner-token tools a script may reach through the broker. Anything else keeps the existing script refusal. */
export const IDENTITY_SCRIPT_BROKERED_TOOLS: readonly string[] = ["ado_rest"];
/** The resource each brokered tool acts on, as approvals and audit rows name it. */
const TOOL_RESOURCE: Readonly<Record<string, string>> = { ado_rest: "ado" };

/** The resource this brokered tool acts on. */
export function identityScriptToolResource(name: string): string {
    return TOOL_RESOURCE[name] ?? name;
}

export function isIdentityScriptBrokeredTool(name: unknown): boolean {
    return typeof name === "string" && IDENTITY_SCRIPT_BROKERED_TOOLS.includes(name);
}

export type IdentityScriptConsentKey = IdentityScriptGrantKey;

/** The owner's pre-approval source (item 6). Answers the approval's origin (for the audit) or null. */
export interface IdentityScriptConsent {
    approval(key: IdentityScriptConsentKey): Promise<{ origin: string } | null>;
}

export interface IdentityScriptToolsDeps {
    /** The worker's registered tool of this name (it carries the trusted identity delegate), or null. */
    ownerTool(name: string): { name: string; handler?: (...args: any[]) => any } | null;
    store: IdentityScriptToolStore;
    /** Absent: no approval exists, so every call answers IDENTITY_GRANT_REQUIRED. */
    consent?: IdentityScriptConsent;
}

export interface IdentityScriptCallContext {
    catalog: { getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null> } | null | undefined;
    /** Reads the Workflow's parent (host side, per call). */
    parentSessionIdOf(): Promise<string | null>;
    workflowSessionId: string;
    runId: string;
    revision: number;
    /** The run's IR hash: an approval names exactly this compiled revision. */
    irSha256: string;
    nodeExecutionId: string;
    step: number;
    /** The root definition's declared script tools. */
    declaredTools: readonly string[];
    /** The run's trusted stop signal (timeout or cancel): once aborted, no call is started or sent. */
    signal?: AbortSignal;
}

type Bound = { provider: string; subject: string; rootSessionId: string; incarnation: string | null };

const MISMATCH_TAIL = ". Nothing was sent; a script in a Run-as-me tree acts only as its owner, inside its own tree, and never as the cluster identity.";

class Refusal extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

async function identityOf(catalog: IdentityScriptCallContext["catalog"], sessionId: string): Promise<SessionIdentity | null> {
    if (typeof catalog?.getSessionIdentity !== "function") return null;
    try { return (await catalog.getSessionIdentity(sessionId)) ?? null; } catch { return null; }
}

function asAuthority(identity: SessionIdentity) {
    return {
        identityMode: identity.mode === "user" || identity.mode === "managed" ? identity.mode : null,
        identity: { provider: identity.provider, subject: identity.subject },
        rootSessionId: identity.rootSessionId,
    } as const;
}

/**
 * One script run's broker for owner-token tools. A tool that is not brokered answers IDENTITY_TOOL_DENIED (the runtime
 * never routes one here). Otherwise answers the tool's result or throws a coded script error.
 */
export function createIdentityScriptToolCaller(deps: IdentityScriptToolsDeps, ctx: IdentityScriptCallContext) {
    let bound: Bound | null = null;
    let calls = 0;
    const record = (who: SessionIdentity | null, name: string, outcome: string, origin: string | null) => deps.store.recordAttempt({
        owner: who?.provider && who?.subject ? { provider: who.provider, subject: who.subject } : null,
        rootSessionId: who?.rootSessionId ?? null, workflowSessionId: ctx.workflowSessionId, runId: ctx.runId,
        nodeExecutionId: ctx.nodeExecutionId, step: ctx.step, tool: name, resource: identityScriptToolResource(name), origin, outcome,
    });
    return async function callOwnerTool(name: string, args: unknown): Promise<unknown> {
        if (!isIdentityScriptBrokeredTool(name)) {
            throw scriptToolError(`${IDENTITY_TOOL_DENIED}: tool ${name} is not available to scripts in identity sessions yet`);
        }
        if (!ctx.declaredTools.includes(name)) {
            throw scriptToolError(`${IDENTITY_TOOL_NOT_DECLARED}: tool ${name} is not declared in this Workflow's scriptTools, so a script `
                + "may not call it. Nothing was sent. Next: declare it in the definition's scriptTools and have the owner approve the new revision.");
        }
        let wf: SessionIdentity | null = null;
        let callId: string;
        let origin: string;
        let tool: NonNullable<ReturnType<IdentityScriptToolsDeps["ownerTool"]>>;
        let consentKey: IdentityScriptConsentKey;
        try {
            if (ctx.signal?.aborted) {
                throw new Refusal(IDENTITY_SCRIPT_STOPPED, `${IDENTITY_SCRIPT_STOPPED}: tool ${name} was not called because the script run was stopped. Nothing was sent.`);
            }
            // Identity, again on every call.
            wf = await identityOf(ctx.catalog, ctx.workflowSessionId);
            const parentId = await ctx.parentSessionIdOf().catch(() => null);
            const parent = parentId ? await identityOf(ctx.catalog, parentId) : null;
            const mismatch = (why: string) => new Refusal(IDENTITY_TREE_MISMATCH, `${IDENTITY_TREE_MISMATCH}: tool ${name} was not called: ${why}${MISMATCH_TAIL}`);
            if (!wf || !parent) throw mismatch("the identity of the Workflow or its parent could not be established");
            if (wf.mode !== "user" || parent.mode !== "user") throw mismatch("the Workflow or its parent is not a Run-as-me session");
            if (!identityTreePermits(asAuthority(wf), asAuthority(parent))) {
                throw mismatch("the Workflow and its parent are not in one Run-as-me tree of one identity");
            }
            const now: Bound = { provider: wf.provider!, subject: wf.subject!, rootSessionId: wf.rootSessionId!, incarnation: wf.incarnation ?? null };
            if (bound === null) bound = now;
            else if (bound.provider !== now.provider || bound.subject !== now.subject || bound.rootSessionId !== now.rootSessionId
                || bound.incarnation !== now.incarnation) {
                throw mismatch("the Workflow's identity changed during this script run");
            }
            const owned = deps.ownerTool(name);
            if (!owned || typeof owned.handler !== "function") throw mismatch("this worker has no owner-token path for the tool");
            tool = owned;
            // Consent: pre-approved only; never asked here.
            consentKey = { owner: { provider: now.provider, subject: now.subject }, rootSessionId: now.rootSessionId,
                workflowSessionId: ctx.workflowSessionId, revision: ctx.revision, irSha256: ctx.irSha256, tool: name, resource: identityScriptToolResource(name) };
            const approval = deps.consent ? await deps.consent.approval(consentKey).catch(() => null) : null;
            if (!approval || typeof approval.origin !== "string" || !approval.origin) {
                throw new Refusal(IDENTITY_GRANT_REQUIRED, `${IDENTITY_GRANT_REQUIRED}: you have not approved ${name} for revision ${ctx.revision} `
                    + "of this Workflow, so its script cannot act as you. Nothing was sent and you were not asked. "
                    + "Next: approve the revision in the portal, then run the Workflow again.");
            }
            origin = approval.origin;
        } catch (error) {
            const code = error instanceof Refusal ? error.code : IDENTITY_TREE_MISMATCH;
            await record(wf?.mode === "user" ? wf : null, name, code, null).catch(() => undefined);
            throw scriptToolError(error instanceof Refusal ? error.message : `${code}: tool ${name} was not called${MISMATCH_TAIL}`);
        }
        // Audit before dispatch.
        try {
            callId = await record(wf, name, "attempt", origin);
        } catch {
            throw scriptToolError(`${IDENTITY_AUDIT_UNAVAILABLE}: tool ${name} was not called because its audit record could not be written. Nothing was sent.`);
        }
        calls += 1;
        let outcome = "unknown";
        // The send boundary (SEC-WFST-003/005): the trusted fetch reads the exact approval again (revoke generations
        // included) and checks the stop signal after the token's own checks, immediately before it sends.
        const approvedOrigin = origin;
        const gate: IdentitySendGate = {
            signal: ctx.signal,
            check: async () => {
                const again = deps.consent ? await deps.consent.approval(consentKey).catch(() => null) : null;
                if (!again || again.origin !== approvedOrigin) {
                    throw Object.assign(new Error("approval withdrawn"), { code: IDENTITY_GRANT_REQUIRED });
                }
            },
        };
        try {
            const opened = openIdentityOwnerTokenTool(tool, ctx.workflowSessionId, { interactive: false, sendGate: gate });
            const result = await opened.handler!(args ?? {}, {
                sessionId: ctx.workflowSessionId, toolCallId: `${ctx.nodeExecutionId}/identity/${calls}`, toolName: name });
            if (result && typeof result === "object" && (result as any).resultType === "failure") {
                outcome = typeof (result as any).code === "string" ? identityScriptOutcome((result as any).code) : "IDENTITY_TOOL_FAILED";
                if (outcome === "unknown") outcome = "IDENTITY_TOOL_FAILED";
            } else {
                outcome = "ok";
                if (result && typeof result === "object" && (result as any).resultType === "success" && "textResultForLlm" in (result as any)) {
                    return (result as any).textResultForLlm;
                }
                return result;
            }
        } catch (error) {
            const code = identityScriptOutcome((error as any)?.code);
            outcome = code === "unknown" || code === "ok" ? "IDENTITY_TOOL_FAILED" : code;
        } finally {
            // SEC-WFST-004: sent but never answered is not a definite failure.
            if (gate.state === "dispatched" && outcome !== "ok") outcome = IDENTITY_OUTCOME_UNKNOWN;
            await deps.store.settle(callId, outcome).catch(() => undefined);
        }
        // Fixed coded text only: no tool or broker text reaches the script.
        throw scriptToolError(`${outcome}: tool ${name} failed`);
    };
}

export interface IdentityScriptGrantDeps {
    catalog: { getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null> } | null | undefined;
    workflows: {
        readDefinition(workflowSessionId: string): Promise<{ parentSessionId: string | null } | null>;
        readRevision(workflowSessionId: string, revision: number): Promise<{ valid: boolean; irSha256: string | null } | null>;
        readRevisionIr(workflowSessionId: string, revision: number, expectedIrSha256?: string): Promise<{ scriptTools?: string[] }>;
    };
    store: IdentityScriptToolStore;
}

/**
 * Item 6: the owner approves (or withdraws) one brokered tool for one valid Workflow revision in their own Run-as-me tree.
 * Called only by the portal's authenticated owner route (never an agent tool). The host takes the root, the IR hash and
 * the declared tools from its own records; the grant is stamped with the current revoke generations by the store.
 */
export async function setIdentityScriptGrant(deps: IdentityScriptGrantDeps,
    input: { owner: { provider: string; subject: string }; workflowSessionId: string; revision: number; tool: string; granted: boolean }):
    Promise<{ grantId: string | null; irSha256: string; rootSessionId: string }> {
    if (!isIdentityScriptBrokeredTool(input.tool)) {
        throw new IdentitySessionError(`${input.tool} is not an owner tool a Workflow script can use.`, IDENTITY_TOOL_DENIED, 400);
    }
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
        throw new IdentitySessionError("The approval needs a Workflow revision.", "WORKFLOW_REVISION_NOT_FOUND", 400);
    }
    const mismatch = () => new IdentitySessionError(
        "Only the owner can approve a tool for a Workflow in their own Run-as-me tree.", IDENTITY_TREE_MISMATCH, 403);
    const identityOf = deps.catalog?.getSessionIdentity?.bind(deps.catalog);
    if (!identityOf) throw mismatch();
    const wf = await identityOf(input.workflowSessionId);
    if (wf?.mode !== "user" || wf.provider !== input.owner.provider || wf.subject !== input.owner.subject || !wf.rootSessionId) throw mismatch();
    const definition = await deps.workflows.readDefinition(input.workflowSessionId);
    const parent = definition?.parentSessionId ? await identityOf(definition.parentSessionId) : null;
    if (!definition || !parent || !identityTreePermits(asAuthority(wf), asAuthority(parent))) throw mismatch();
    const revision = await deps.workflows.readRevision(input.workflowSessionId, input.revision);
    if (!revision?.valid || !revision.irSha256) {
        throw new IdentitySessionError("That Workflow revision does not exist or is not valid.", "WORKFLOW_REVISION_NOT_FOUND", 404);
    }
    const ir = await deps.workflows.readRevisionIr(input.workflowSessionId, input.revision, revision.irSha256);
    if (input.granted && !(ir.scriptTools ?? []).includes(input.tool)) {
        throw new IdentitySessionError(`Revision ${input.revision} does not declare ${input.tool} in scriptTools.`, IDENTITY_TOOL_NOT_DECLARED, 400);
    }
    const key: IdentityScriptGrantKey = { owner: { provider: input.owner.provider, subject: input.owner.subject }, rootSessionId: wf.rootSessionId,
        workflowSessionId: input.workflowSessionId, revision: input.revision, irSha256: revision.irSha256, tool: input.tool,
        resource: identityScriptToolResource(input.tool) };
    const result = await deps.store.setGrant(key, input.granted);
    return { grantId: result?.grantId ?? null, irSha256: revision.irSha256, rootSessionId: wf.rootSessionId };
}
