/**
 * WF-SCRIPT-TOOLS (design rev 3): a Workflow script step in a Run-as-me tree calls an owner-token tool (first, ado_rest).
 *
 * The call runs on the host, through openIdentityOwnerTokenTool, the one entry point agent steps use too; the script
 * gets only the result on its fd 4 channel. The token never enters the sandbox. Every call, in this order:
 *   1. allowlist: the tool is a brokered owner-token tool and the root definition declares it in scriptTools;
 *   2. identity: the Workflow session and its parent are Run-as-me sessions of one identity and one root
 *      (identityTreePermits), and both match what the first call bound; anything else, or an as-cluster session on
 *      either side, fails closed (IDENTITY_TREE_MISMATCH) before any executor or tool binding is opened;
 *   3. consent: the same one approval agent tools use. The token broker serves this tree's cached token for the
 *      service, or asks the owner with the normal Allow prompt (per session tree and service). There is no stored
 *      per-step or per-tool grant;
 *   4. audit (AUDIT-1, only when PILOTSWARM_IDENTITY_TOOL_AUDIT is on): the delegate's one audit writer records the call
 *      in identity_tool_calls with this run, node execution and step; if the attempt row cannot be written nothing is
 *      sent. A refusal here, after the allowlist check, is recorded by the same writer (best effort);
 *   5. dispatch through the entry point with a send gate: after the token's checks (a tree or owner revoke sends
 *      nothing) and immediately before sending, the trusted fetch checks the run's stop signal (IDENTITY_SCRIPT_STOPPED).
 *      A request that left but was never answered is IDENTITY_OUTCOME_UNKNOWN, never a definite failure. The script
 *      sees the result, or fixed coded text.
 * Run, step and session come from the host, never from the script's arguments.
 */
import { identityTreePermits } from "./authority.js";
import { IDENTITY_TOOL_DENIED, scriptToolError } from "./script-sandbox.js";
import { IDENTITY_SESSION_DENIED, IDENTITY_UNDELEGATED_TOOL, openIdentityOwnerTokenTool, type IdentitySendGate, type SessionIdentity } from "../identity-sessions.js";
import { IDENTITY_SCRIPT_STOPPED } from "../identity-ado-tools.js";
import {
    IDENTITY_AUDIT_UNAVAILABLE, IDENTITY_OUTCOME_UNKNOWN, identityToolOutcome, type IdentityToolAudit,
} from "../identity-tool-audit.js";

export { IDENTITY_AUDIT_UNAVAILABLE, IDENTITY_OUTCOME_UNKNOWN };
export const IDENTITY_TREE_MISMATCH = "IDENTITY_TREE_MISMATCH";
export const IDENTITY_TOOL_NOT_DECLARED = "IDENTITY_TOOL_NOT_DECLARED";

/** Owner-token tools a script may reach through the broker. Anything else keeps the existing script refusal. */
export const IDENTITY_SCRIPT_BROKERED_TOOLS: readonly string[] = ["ado_rest"];
/** The resource each brokered tool acts on, as the Allow prompt and audit rows name it. */
const TOOL_RESOURCE: Readonly<Record<string, string>> = { ado_rest: "ado" };

/** The resource this brokered tool acts on. */
export function identityScriptToolResource(name: string): string {
    return TOOL_RESOURCE[name] ?? name;
}

export function isIdentityScriptBrokeredTool(name: unknown): boolean {
    return typeof name === "string" && IDENTITY_SCRIPT_BROKERED_TOOLS.includes(name);
}

export interface IdentityScriptToolsDeps {
    /** The worker's registered tool of this name (it carries the trusted identity delegate), or null. */
    ownerTool(name: string): { name: string; handler?: (...args: any[]) => any } | null;
    /** The delegation's one audit writer (AUDIT-1), or null when PILOTSWARM_IDENTITY_TOOL_AUDIT is off. */
    audit?: IdentityToolAudit | null;
}

export interface IdentityScriptCallContext {
    catalog: { getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null> } | null | undefined;
    /** Reads the Workflow's parent (host side, per call). */
    parentSessionIdOf(): Promise<string | null>;
    workflowSessionId: string;
    runId: string;
    revision: number;
    /** The run's IR hash. */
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
    const workflow = { runId: ctx.runId, nodeExecutionId: ctx.nodeExecutionId, step: ctx.step };
    const refuse = (who: SessionIdentity | null, name: string, code: string) => deps.audit?.refuse({
        owner: who?.provider && who?.subject ? { provider: who.provider, subject: who.subject } : null,
        rootSessionId: who?.rootSessionId ?? null, sessionId: ctx.workflowSessionId, ...workflow,
        tool: name, resource: identityScriptToolResource(name),
    }, code);
    return async function callOwnerTool(name: string, args: unknown): Promise<unknown> {
        if (!isIdentityScriptBrokeredTool(name)) {
            throw scriptToolError(`${IDENTITY_TOOL_DENIED}: tool ${name} is not available to scripts in identity sessions yet`);
        }
        if (!ctx.declaredTools.includes(name)) {
            throw scriptToolError(`${IDENTITY_TOOL_NOT_DECLARED}: tool ${name} is not declared in this Workflow's scriptTools, so a script `
                + "may not call it. Nothing was sent. Next: declare it in the definition's scriptTools.");
        }
        let wf: SessionIdentity | null = null;
        let tool: NonNullable<ReturnType<IdentityScriptToolsDeps["ownerTool"]>>;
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
        } catch (error) {
            const code = error instanceof Refusal ? error.code : IDENTITY_TREE_MISMATCH;
            await Promise.resolve(refuse(wf?.mode === "user" ? wf : null, name, code)).catch(() => undefined);
            throw scriptToolError(error instanceof Refusal ? error.message : `${code}: tool ${name} was not called${MISMATCH_TAIL}`);
        }
        calls += 1;
        let outcome = "IDENTITY_TOOL_FAILED";
        // The send boundary (SEC-WFST-003/005): after the token's own checks (tree and owner revokes included), the
        // trusted fetch checks the stop signal immediately before it sends.
        const gate: IdentitySendGate = { signal: ctx.signal };
        try {
            // The delegate writes and settles this call's audit row, with the run, node execution and step.
            let opened: ReturnType<typeof openIdentityOwnerTokenTool>;
            try {
                opened = openIdentityOwnerTokenTool(tool, ctx.workflowSessionId, { sendGate: gate, workflow });
            } catch (error) {
                // Refused before the trusted delegate (an untrusted delegate): no delegate row exists, so record it here.
                const code = identityToolOutcome((error as any)?.code);
                await Promise.resolve(refuse(wf, name, code === "ok" || code === "attempt" ? "IDENTITY_TOOL_FAILED" : code)).catch(() => undefined);
                throw error;
            }
            if ((opened as any)[IDENTITY_UNDELEGATED_TOOL] === true) {
                // No trusted delegate, so no delegate row: record the refusal here. The handler is not run.
                await Promise.resolve(refuse(wf, name, IDENTITY_SESSION_DENIED)).catch(() => undefined);
                throw scriptToolError(`${IDENTITY_SESSION_DENIED}: tool ${name} failed`);
            }
            const result = await opened.handler!(args ?? {}, {
                sessionId: ctx.workflowSessionId, toolCallId: `${ctx.nodeExecutionId}/identity/${calls}`, toolName: name });
            if (result && typeof result === "object" && (result as any).resultType === "failure") {
                outcome = typeof (result as any).code === "string" ? identityToolOutcome((result as any).code) : "IDENTITY_TOOL_FAILED";
                if (outcome === "ok" || outcome === "attempt") outcome = "IDENTITY_TOOL_FAILED";
            } else {
                outcome = "ok";
                if (result && typeof result === "object" && (result as any).resultType === "success" && "textResultForLlm" in (result as any)) {
                    return (result as any).textResultForLlm;
                }
                return result;
            }
        } catch (error) {
            const code = identityToolOutcome((error as any)?.code);
            outcome = code === "ok" || code === "attempt" ? "IDENTITY_TOOL_FAILED" : code;
        } finally {
            // SEC-WFST-004: sent but never answered is not a definite failure.
            if (gate.state === "dispatched" && outcome !== "ok") outcome = IDENTITY_OUTCOME_UNKNOWN;
        }
        // Fixed coded text only: no tool or broker text reaches the script.
        throw scriptToolError(`${outcome}: tool ${name} failed`);
    };
}
