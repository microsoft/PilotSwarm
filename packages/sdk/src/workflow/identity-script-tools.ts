/**
 * A Workflow script step in an owner-bound tree calls an owner-token tool (a tool that
 * declares `identityCredential: "user"`).
 *
 * The call runs on the host, through openIdentityOwnerTokenTool, the one entry point agent steps use too; the script
 * gets only the result on its fd 4 channel. The token never enters the sandbox. Every call, in this order:
 *   1. route: identityToolRoute(tool, "script-step") decides. A delegated tool needs no declaration in the definition:
 *      like an agent step's call, it is gated by the consent below. A display-only canvas tool (host-canvas) runs host-side through the canvas handlers, which keep it
 *      inside the tree and display-only; it holds no credential. Every other tool is refused
 *      with the policy's coded text (a stamp tool: IDENTITY_USER_AUTH_UNAVAILABLE; a canvas KV, canvas app or facts tool:
 *      its setting's code while the setting is off, IDENTITY_TOOL_DENIED while it is on);
 *   2. identity: the Workflow session and its parent are owner-bound sessions of one identity and one root
 *      (ownerTokenPathPermits, rule F3: an owner's token never leaves its identity and tree, whatever the pair rule), and both match what the first call bound; anything else, or an as-cluster session on
 *      either side, fails closed (IDENTITY_TREE_MISMATCH) before any executor or tool binding is opened;
 *   3. consent: the same one approval agent tools use. The token broker serves this tree's cached token for the
 *      service, or asks the owner with the normal Allow prompt (per session tree and service). There is no stored
 *      per-step or per-tool grant;
 *   4. dispatch through the entry point with a send gate: after the token's checks (a tree or owner revoke sends
 *      nothing) and immediately before sending, the trusted fetch checks the run's stop signal (IDENTITY_SCRIPT_STOPPED).
 *      A request that left but was never answered is IDENTITY_OUTCOME_UNKNOWN, never a definite failure. The script
 *      sees the result, or fixed coded text.
 * Run, step and session come from the host, never from the script's arguments.
 */
import { catalogSessionFeatures } from "../identity-features.js";
import { scriptToolError } from "./script-sandbox.js";
import { identityRouteRefusal, identityToolRoute, isIdentityFactsOffTool } from "../identity-tool-policy.js";
import { runInIdentityTree } from "../identity-stamp-guard.js";
import { IDENTITY_SESSION_DENIED, IDENTITY_UNDELEGATED_TOOL, identityFactsDisabledError, openIdentityOwnerTokenTool, ownerTokenPathPermits, resolveSessionIdentityId, sessionIsOwnerBound, storedIdentityBinding, type IdentitySendGate, type SessionIdentity } from "../identity-sessions.js";
import { evaluateToolIdentity, toolIdentityBinding } from "../tool-identity-check.js";
import { IDENTITY_SCRIPT_STOPPED } from "../identity-user-fetch.js";

/** The request left the host but no answer came back: the service may have acted on it. */
export const IDENTITY_OUTCOME_UNKNOWN = "IDENTITY_OUTCOME_UNKNOWN";
export const IDENTITY_TREE_MISMATCH = "IDENTITY_TREE_MISMATCH";

/** The code of a failed call; anything that is not a fixed code is IDENTITY_TOOL_FAILED. */
function failureCode(value: unknown): string {
    return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : "IDENTITY_TOOL_FAILED";
}

export interface IdentityScriptToolsDeps {
    /** The worker's registered tool of this name (it carries the trusted identity delegate), or null. */
    ownerTool(name: string): { name: string; handler?: (...args: any[]) => any } | null;
    /**
     * Runs a display-only canvas tool (draw/update/read/show_canvas) host-side with the Workflow session as the writer,
     * through the same canvas handlers agent steps use (tree and display-only checks included). Absent: canvas is refused.
     */
    canvas?(name: string, args: unknown, opts: { workflowSessionId: string; signal?: AbortSignal }): Promise<unknown>;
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
    /** The run's trusted stop signal (timeout or cancel): once aborted, no call is started or sent. */
    signal?: AbortSignal;
}

type Bound = { provider: string; subject: string; rootSessionId: string; incarnation: string | null };

const MISMATCH_TAIL = ". Nothing was sent; a script in an owner-bound tree acts only as its owner, inside its own tree, and never with the deployment's own credentials.";

class Refusal extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

async function identityOf(catalog: IdentityScriptCallContext["catalog"], sessionId: string): Promise<SessionIdentity | null> {
    if (typeof catalog?.getSessionIdentity !== "function") return null;
    try { return (await catalog.getSessionIdentity(sessionId)) ?? null; } catch { return null; }
}

function asAuthority(identity: SessionIdentity) {
    return {
        identityMode: identity.mode === "user" || identity.mode === "default" ? identity.mode : null,
        identityId: identity.identity ?? null,
        binding: identity.binding ?? null,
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
    /** A display-only canvas call: the Workflow and its parent must be owner-bound sessions of one tree; the canvas
     * handlers then check the target (own tree, display-only). No credential is used. */
    const callCanvas = async (name: string, args: unknown): Promise<unknown> => {
        if (ctx.signal?.aborted) {
            throw scriptToolError(`${IDENTITY_SCRIPT_STOPPED}: tool ${name} was not called because the script run was stopped. Nothing was sent.`);
        }
        const wf = await identityOf(ctx.catalog, ctx.workflowSessionId);
        const parentId = await ctx.parentSessionIdOf().catch(() => null);
        const parent = parentId ? await identityOf(ctx.catalog, parentId) : null;
        if (!wf || !parent || !ownerTokenPathPermits(asAuthority(wf), asAuthority(parent))) {
            throw scriptToolError(`${IDENTITY_TREE_MISMATCH}: tool ${name} was not called: the Workflow and its parent are not in one `
                + `owner-bound tree of one identity${MISMATCH_TAIL}`);
        }
        const result: any = await deps.canvas!(name, args, { workflowSessionId: ctx.workflowSessionId, signal: ctx.signal });
        if (result && typeof result === "object" && typeof result.error === "string") {
            throw Object.assign(scriptToolError(result.error), typeof result.code === "string" ? { code: result.code } : {});
        }
        return result;
    };
    // Every call runs in the identity-tree scope: a stamp credential source throws there (all-or-nothing identity).
    return function callOwnerTool(name: string, args: unknown): Promise<unknown> {
        return runInIdentityTree(ctx.workflowSessionId, () => callOwnerToolInTree(name, args));
    };
    async function callOwnerToolInTree(name: string, args: unknown): Promise<unknown> {
        // The Workflow's bound identity's declared features decide only the refusal code of a feature tool here: off, its
        // feature's code (facts: IDENTITY_FACTS_DISABLED); on, the script-step rule (a script has no session to run it in:
        // IDENTITY_TOOL_DENIED). An identity that does not resolve declares nothing.
        const settings = await catalogSessionFeatures(ctx.catalog as any, ctx.workflowSessionId);
        if (settings.facts !== "on" && isIdentityFactsOffTool(name)) throw scriptToolError(identityFactsDisabledError(name).message);
        // 3a-2: routed for the Workflow's exact bound identity (none resolved: every tool refused).
        const caller = (await identityOf(ctx.catalog, ctx.workflowSessionId))?.identity ?? null;
        const route = identityToolRoute(name, "script-step", {
            canvas: settings.canvas && typeof deps.canvas === "function" && typeof ctx.catalog?.getSessionIdentity === "function",
            facts: settings.facts === "on", canvasKv: settings.canvasKv === true, canvasApps: settings.canvasApps === true,
            workflows: true, delegatedApp: true,
        }, caller);
        if (route === "host-canvas") return callCanvas(name, args);
        if (route !== "delegated") {
            const refused = identityRouteRefusal(name, route)!;
            throw scriptToolError(`${refused.code}: ${refused.message}`);
        }
        let tool: NonNullable<ReturnType<IdentityScriptToolsDeps["ownerTool"]>>;
        try {
            if (ctx.signal?.aborted) {
                throw new Refusal(IDENTITY_SCRIPT_STOPPED, `${IDENTITY_SCRIPT_STOPPED}: tool ${name} was not called because the script run was stopped. Nothing was sent.`);
            }
            // Identity, again on every call.
            const wf = await identityOf(ctx.catalog, ctx.workflowSessionId);
            const parentId = await ctx.parentSessionIdOf().catch(() => null);
            const parent = parentId ? await identityOf(ctx.catalog, parentId) : null;
            const mismatch = (why: string) => new Refusal(IDENTITY_TREE_MISMATCH, `${IDENTITY_TREE_MISMATCH}: tool ${name} was not called: ${why}${MISMATCH_TAIL}`);
            if (!wf || !parent) throw mismatch("the identity of the Workflow or its parent could not be established");
            if (!sessionIsOwnerBound(wf) || !sessionIsOwnerBound(parent)) throw mismatch("the Workflow or its parent is not an owner-bound session");
            if (!ownerTokenPathPermits(asAuthority(wf), asAuthority(parent))) {
                throw mismatch("the Workflow and its parent are not in one owner-bound tree of one identity");
            }
            const now: Bound = { provider: wf.provider!, subject: wf.subject!, rootSessionId: wf.rootSessionId!, incarnation: wf.incarnation ?? null };
            if (bound === null) bound = now;
            else if (bound.provider !== now.provider || bound.subject !== now.subject || bound.rootSessionId !== now.rootSessionId
                || bound.incarnation !== now.incarnation) {
                throw mismatch("the Workflow's identity changed during this script run");
            }
            const owned = deps.ownerTool(name);
            if (!owned || typeof owned.handler !== "function") throw mismatch("this worker has no owner-token path for the tool");
            // The tool's current row decides the Workflow's caller, before any consent, credential or send.
            const binding = toolIdentityBinding(owned);
            const decision = evaluateToolIdentity({ binding, callerIdentityId: resolveSessionIdentityId(wf.identity ?? null, null, storedIdentityBinding(wf)),
                tool: name, undeclared: binding === null });
            if (!decision.ok) throw new Refusal(decision.code, `${decision.code}: ${decision.message}`);
            tool = owned;
        } catch (error) {
            const code = error instanceof Refusal ? error.code : IDENTITY_TREE_MISMATCH;
            throw scriptToolError(error instanceof Refusal ? error.message : `${code}: tool ${name} was not called${MISMATCH_TAIL}`);
        }
        calls += 1;
        let outcome = "IDENTITY_TOOL_FAILED";
        // The send boundary: after the token's own checks (tree and owner revokes included), the
        // trusted fetch checks the stop signal immediately before it sends.
        const gate: IdentitySendGate = { signal: ctx.signal };
        try {
            const opened = openIdentityOwnerTokenTool(tool, ctx.workflowSessionId, { sendGate: gate });
            if ((opened as any)[IDENTITY_UNDELEGATED_TOOL] === true) {
                // No trusted delegate: the handler is not run.
                throw scriptToolError(`${IDENTITY_SESSION_DENIED}: tool ${name} failed`);
            }
            const result = await opened.handler!(args ?? {}, {
                sessionId: ctx.workflowSessionId, toolCallId: `${ctx.nodeExecutionId}/identity/${calls}`, toolName: name });
            if (result && typeof result === "object" && (result as any).resultType === "failure") {
                outcome = failureCode((result as any).code);
            } else {
                outcome = "ok";
                if (result && typeof result === "object" && (result as any).resultType === "success" && "textResultForLlm" in (result as any)) {
                    return (result as any).textResultForLlm;
                }
                return result;
            }
        } catch (error) {
            outcome = failureCode((error as any)?.code);
        } finally {
            // Sent but never answered is not a definite failure.
            if (gate.state === "dispatched" && outcome !== "ok") outcome = IDENTITY_OUTCOME_UNKNOWN;
        }
        // Fixed coded text only: no tool or broker text reaches the script.
        throw scriptToolError(`${outcome}: tool ${name} failed`);
    };
}
