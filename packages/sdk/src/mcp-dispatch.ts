/**
 * IDENT-MANIFEST step 4: the forwarding-time pieces shared by PilotSwarm's MCP dispatch gates (the session-bound HTTP
 * gate now; the STDIO host relay in step 5).
 *
 * A gate never takes the server from the request: it holds the trusted canonical binding of its endpoint. It reads the
 * actual wire tool from `params.name` of each `tools/call` and decides it on the pair's CURRENT row with the one
 * evaluator, right before any credential is read or anything is forwarded. Protocol traffic (initialize, listings,
 * notifications, ping) carries no tool authority. Anything else (a batch, an unknown method, an unparseable body) is
 * refused with MCP_ROUTE_UNSUPPORTED.
 *
 * The executor credential primitive (mcpExecutorRoute) chooses how Y's credential is obtained for one call, from the
 * published transport binding and Y's registration only: a public binding sends none (Y is still resolved); the
 * default identity uses the deployment's configured headers; an owner-bound identity goes through the owner's user
 * fetch (the broker, with the verified owner); a custom identity through its own registered provider. Anything else
 * has no route and is refused: there is no other identity, ambient retry or anonymous downgrade.
 */
import { identityRegistry, mcpDeclaredToolNames, mcpPackageInService, mcpPublishedBinding, mcpTransportBindingFingerprint, type McpTransportBinding, type PublishedMcpBinding } from "./identity-registry.js";
import { getIdentityTokenResource, resolveIdentityTokenResources } from "./identity-token-resources.js";
import { mcpToolIdentityDecision, TOOL_RUN_AS_DENIED, type ToolIdentityCheckResult } from "./tool-identity-check.js";

export const MCP_ROUTE_UNSUPPORTED = "MCP_ROUTE_UNSUPPORTED";

/** Methods that carry no tool authority: forwarded after the protocol check, never as a tool call. */
const PROTOCOL_METHODS = new Set([
    "initialize", "ping", "tools/list", "resources/list", "resources/templates/list", "prompts/list", "logging/setLevel",
]);

export type McpFrameClass =
    | { readonly kind: "call"; readonly id: unknown; readonly tool: string }
    | { readonly kind: "protocol"; readonly id: unknown; readonly method: string }
    | { readonly kind: "response"; readonly id: unknown }
    | { readonly kind: "unsupported"; readonly id: unknown; readonly reason: string };

/** Classify one parsed JSON-RPC message (an object; an array is a batch and is unsupported). */
export function classifyMcpMessage(message: unknown): McpFrameClass {
    if (Array.isArray(message)) return { kind: "unsupported", id: undefined, reason: "a JSON-RPC batch is not supported" };
    if (!message || typeof message !== "object") return { kind: "unsupported", id: undefined, reason: "the body is not a JSON-RPC message" };
    const record = message as Record<string, unknown>;
    const id = record.id;
    if (!Object.hasOwn(record, "method")) {
        return Object.hasOwn(record, "result") || Object.hasOwn(record, "error")
            ? { kind: "response", id }
            : { kind: "unsupported", id, reason: "the message has no method" };
    }
    const method = record.method;
    if (typeof method !== "string" || method === "") return { kind: "unsupported", id, reason: "the method is not a string" };
    const params = record.params;
    const named = params && typeof params === "object" && !Array.isArray(params) && Object.hasOwn(params, "name");
    if (method === "tools/call") {
        const tool = named ? (params as Record<string, unknown>).name : undefined;
        if (typeof tool !== "string" || tool === "") return { kind: "unsupported", id, reason: "tools/call without a tool name" };
        return { kind: "call", id, tool };
    }
    if (PROTOCOL_METHODS.has(method) || method.startsWith("notifications/")) {
        // A protocol method never names a tool; one that does is not a route a gate understands.
        if (named && method !== "initialize") return { kind: "unsupported", id, reason: `${method} names a tool` };
        return { kind: "protocol", id, method };
    }
    return { kind: "unsupported", id, reason: `method ${method} is not supported by the gate` };
}

/** Classify a request body text: one JSON-RPC message, or MCP_ROUTE_UNSUPPORTED. */
export function classifyMcpBody(body: string | undefined | null): McpFrameClass {
    if (body === undefined || body === null || body.trim() === "") return { kind: "unsupported", id: undefined, reason: "the request has no JSON-RPC body" };
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return { kind: "unsupported", id: undefined, reason: "the body is not JSON" }; }
    return classifyMcpMessage(parsed);
}

/**
 * Protocol use of a server: the caller must be admitted, on the current rows, to at least one declared method. Answers
 * the admitted methods and the executors they resolve to (empty: the caller may not use the server at all).
 */
export function mcpProtocolAdmission(server: string, callerIdentityId: string | null | undefined): { tools: Set<string>; executors: Set<string> } {
    const tools = new Set<string>();
    const executors = new Set<string>();
    for (const tool of mcpDeclaredToolNames(server)) {
        const decision = mcpToolIdentityDecision({ server, tool, callerIdentityId });
        if (decision.ok) { tools.add(tool); executors.add(decision.runAsIdentityId); }
    }
    return { tools, executors };
}

/** How Y's credential is obtained for one call on a binding. */
export type McpExecutorRoute =
    | { readonly kind: "public"; readonly executor: string }
    | { readonly kind: "configured"; readonly executor: string }
    | { readonly kind: "owner"; readonly executor: string; readonly target: string }
    | { readonly kind: "provider"; readonly executor: string; readonly target: string }
    | { readonly kind: "refused"; readonly executor: string; readonly code: string; readonly message: string };

/** True when the binding carries no credential material at all (no configured header, no credential target). */
export function mcpBindingIsPublic(binding: McpTransportBinding): boolean {
    return Object.keys(binding.headers ?? {}).length === 0 && !binding.credentialTarget;
}

/**
 * The executor credential primitive: Y's route on this binding, from the binding and Y's registration only. Never
 * reads a token. A route that does not exist is refused (TOOL_RUN_AS_DENIED); the caller is never substituted.
 */
export function mcpExecutorRoute(binding: McpTransportBinding, executor: string, server: string): McpExecutorRoute {
    const refused = (why: string): McpExecutorRoute => ({ kind: "refused", executor, code: TOOL_RUN_AS_DENIED,
        message: `MCP server "${server}" runs this call as '${executor}', ${why}; nothing was sent.` });
    let identity: ReturnType<ReturnType<typeof identityRegistry>["get"]> | undefined;
    let defaultId: string | null = null;
    try {
        const registry = identityRegistry();
        identity = registry.get(executor);
        defaultId = registry.defaultIdentity().id;
    } catch { identity = undefined; }
    if (!identity) return refused("which is not registered");
    if (mcpBindingIsPublic(binding)) return { kind: "public", executor };
    if (executor === defaultId && Object.keys(binding.headers ?? {}).length > 0) return { kind: "configured", executor };
    if (identity.ownerBound || identity.providerKind === "owner-token-broker") {
        return binding.credentialTarget ? { kind: "owner", executor, target: binding.credentialTarget }
            : refused("and the server has no credential target for an owner-bound identity");
    }
    if (identity.providerKind === "custom") {
        return binding.credentialTarget ? { kind: "provider", executor, target: binding.credentialTarget }
            : refused("and the server has no credential target for its provider");
    }
    return refused("which has no credential route on this server");
}

/** Whether a binding's URL may receive a token of this credential target: https, and one of the target's hosts. */
export function mcpTargetHostAllowed(url: string | undefined, target: string, env: Record<string, string | undefined> = process.env): boolean {
    try {
        const { protocol, hostname } = new URL(url ?? "");
        const hosts = getIdentityTokenResource(resolveIdentityTokenResources(env), target).hosts ?? [];
        return protocol === "https:" && hosts.some((host) => host.toLowerCase() === hostname.toLowerCase());
    } catch { return false; }
}

/**
 * The binding a session's server is served with: the published one of its id. A package server that is not published uses the
 * definition it was attached with; a pinned revision's (`exact`) always does, as the published one is the active revision's,
 * and only while its package is in service.
 */
export function mcpServingBinding(request: { canonicalId: string; attached?: McpTransportBinding; exact?: boolean }): PublishedMcpBinding | null {
    const attached = request.canonicalId.startsWith("pkg:") ? request.attached : undefined;
    if (attached && request.exact && !mcpPackageInService(request.canonicalId)) return null;
    const published = attached && request.exact ? null : mcpPublishedBinding(request.canonicalId);
    return published ?? (attached ? { binding: attached, fingerprint: mcpTransportBindingFingerprint(attached) } : null);
}

/** The refusal text of a decision, prefixed with its code. */
export function mcpDecisionText(decision: Extract<ToolIdentityCheckResult, { ok: false }>): string {
    return `${decision.code}: ${decision.message}`;
}
