import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sessionIdShape } from "../session-id.js";
import type { PilotSwarmSession } from "pilotswarm-sdk";
import { formatToolsSandboxError, isToolsSandboxCodedError } from "pilotswarm-sdk";
import type { ServerContext } from "../context.js";
import { jsonResult, errorResult, withToolErrors } from "../util/respond.js";
import { resolveDirectModeOwner, toolsSandboxSelectionZod } from "./tools-sandbox.js";
import { discoveryContext, identityRegistry, identityBindError, fixedIdentityRefusal, readCreateSelector, identityCreateRefusal, IDENTITY_USER_AUTHENTICATION_REQUIRED, IDENTITY_USER_AUTH_SERVICE_ONLY } from "pilotswarm-sdk";
import { currentPersonalCaller } from "../personal.js";

/**
 * An identity-selection failure as an MCP tool error: the fixed code, message and fix only, rebuilt from the code (in
 * process or from the Web API), never the error's own text.
 */
export function identityBindResult(error: unknown, extra?: Record<string, unknown>) {
    const fixed = fixedIdentityRefusal(error);
    if (!fixed) return null;
    return errorResult(fixed.message, { code: fixed.code, ...(fixed.fix ? { fix: fixed.fix } : {}), ...(extra ?? {}) });
}

/** START-ID: the one connection refusal of a connection that is not personal Web API mode (plan rev 3a, "Refusal order"). */
const connectionRefusal = () => identityBindResult(identityBindError(IDENTITY_USER_AUTHENTICATION_REQUIRED, IDENTITY_USER_AUTH_SERVICE_ONLY))!;

/** Whether the registry's default identity is owner-bound (an omitted selector binds it). */
function defaultIsOwnerBound(): boolean {
    try { return identityRegistry().defaultIdentity()?.ownerBound === true; } catch { return false; }
}

/** MCP binds no owner-bound identity (a service connection asserts no signed-in person): such an id is not bindable here. */
function mcpRefusesIdentity(id: string | undefined): boolean {
    return id !== undefined && identityRegistry().get(id)?.ownerBound === true;
}

/** The identity argument of the create tools. */
export const identitySelectorShape = {
    identity: z.unknown().optional()
        .describe("The logical identity to bind the new session to, exactly as registered (list_bindable_identities); an explicit \"default\" is the identity named default. Omitted: the configured default. Owner-bound identities only for a personal pilotswarm auth login in Web API mode"),
    identity_id: z.unknown().optional().describe("Deprecated: use identity (the same single name; both together are refused)"),
    identity_mode: z.unknown().optional().describe("Retired: refused. Use identity"),
};

/**
 * START-ID over MCP: the identity a create tool's raw arguments name, checked in the one refusal order before anything is
 * created. `callerHolds` answers whether a personal login still is the account that asked: a create releases its reference
 * and runs follow-ups only while it does.
 */
export async function readIdentityForCreate(ctx: ServerContext, args: Record<string, unknown>): Promise<
    { refused: ReturnType<typeof connectionRefusal> } | { identity: { identity?: string }; callerHolds: () => Promise<boolean> }> {
    // Step 1 (SEC-3): a personal login whose pinned account is not confirmed — at start or now — gets the fixed
    // missing-login refusal before anything else: no create, reference or follow-up. It never falls back to a nonpersonal
    // create. A deliberately nonpersonal connection is not affected.
    const confirmed = ctx.webMode ? await currentPersonalCaller(ctx) : null;
    if (ctx.personalConnection === true && !confirmed) {
        return { refused: identityBindResult(identityBindError(IDENTITY_USER_AUTHENTICATION_REQUIRED))! };
    }
    // Step 2: the selector on the raw arguments (retired identity_mode, override keys, identity with identity_id, a
    // malformed name, any other spelling), before the connection class or any create.
    let id: string | undefined;
    try {
        id = readCreateSelector(args, { accepted: ["identity", "identity_id"] }).identityId;
    } catch (error) {
        const refused = identityBindResult(error);
        if (refused) return { refused };
        throw error;
    }
    // REQ16 section M: a personal login on its confirmed account lets the portal decide; a connection that is not personal
    // gets the one connection refusal for every create that would not bind, whatever the name class (an owner-bound name or
    // default, here before any call).
    if (!confirmed && (mcpRefusesIdentity(id) || (id === undefined && defaultIsOwnerBound()))) return { refused: connectionRefusal() };
    return {
        identity: id !== undefined ? { identity: id } : {},
        callerHolds: async () => {
            if (!confirmed) return true;
            const now = await currentPersonalCaller(ctx);
            return Boolean(now) && now!.provider === confirmed.provider && now!.subject === confirmed.subject;
        },
    };
}

/** The answer of a create whose caller no longer holds: the safe 401, no reference, and what was already done. */
export const createWithheld = (completed: string[]) => identityBindResult(identityBindError(IDENTITY_USER_AUTHENTICATION_REQUIRED), { completed: [...completed] })!;

/**
 * An identity refusal of a create (the writer's or the Web API's) as the tool's answer, or null for any other error: the
 * connection refusal on a connection that is not personal; the generic selection refusal for the feature being off on a
 * personal one; every other identity refusal as fixed.
 */
export async function identityCreateResult(ctx: ServerContext, error: unknown) {
    const personalNow = ctx.webMode && Boolean(await currentPersonalCaller(ctx).catch(() => null));
    return identityBindResult(identityCreateRefusal(error, { supported: personalNow }) ?? error);
}

// Cache session objects so send_and_wait can reuse them instead of
// calling resumeSession() which incorrectly assumes the orchestration
// is already running. Mirrors the host pattern of holding onto sess.
// Handles carry their client's authority. Never reuse them across server contexts.
const contextCaches = new WeakMap<ServerContext, Map<string, PilotSwarmSession>>();

function cacheFor(ctx: ServerContext): Map<string, PilotSwarmSession> {
    let cache = contextCaches.get(ctx);
    if (!cache) {
        cache = new Map<string, PilotSwarmSession>();
        contextCaches.set(ctx, cache);
    }
    return cache;
}

export function cacheSessionHandle(ctx: ServerContext, session: PilotSwarmSession): void {
    cacheFor(ctx).set(session.sessionId, session);
}

export function registerSessionTools(server: McpServer, ctx: ServerContext) {
    const sessionCache = cacheFor(ctx);
    // 0. list_bindable_identities — the identities a new session may bind to here (display only)
    server.registerTool(
        "list_bindable_identities",
        {
            title: "List Bindable Identities",
            description: "The identities a new session may bind to over MCP: { identities: [{ id, label, default, description? }] }, default first. "
                + "Display only: create_session checks again. Owner-bound identities are available only to a personal "
                + "`pilotswarm auth login` in Web API mode; never over a static credential, a shared connection or direct mode.",
            inputSchema: {},
        },
        async () => {
            try {
                const result: any = ctx.webMode
                    ? await (ctx.client as any).listBindableIdentities()
                    // REQ16: direct mode has no signed-in person (discoveryContext), so no owner-bound identity.
                    : identityRegistry().listBindable(null, discoveryContext("mcp", false));
                const rows = Array.isArray(result?.identities) ? result.identities : [];
                // REQ16 section M: only a personal login, still on its confirmed account, sees what the portal lists.
                const personal = ctx.webMode && Boolean(await currentPersonalCaller(ctx));
                return jsonResult({ identities: personal ? rows : rows.filter((row: any) => !mcpRefusesIdentity(String(row?.id))) });
            } catch (err: unknown) {
                return identityBindResult(err) ?? identityBindResult(identityBindError("IDENTITY_BIND_CHECK_UNAVAILABLE"))!;
            }
        },
    );

    // 1. create_session — Create a new PilotSwarm session
    server.registerTool(
        "create_session",
        {
            title: "Create Session",
            description: "Create a new PilotSwarm session, optionally bound to a named agent",
            // START-ID: passthrough, so the identity selector is read on the arguments as they arrived (nothing stripped first).
            inputSchema: z.object({
                model: z.string().optional().describe("Model to use for the session"),
                agent: z.string().optional().describe("Agent name to bind the session to"),
                system_message: z.string().optional().describe("Custom system message (direct mode only — the Web API has no carrier for worker-side options)"),
                title: z.string().min(1).max(512).optional().describe("Optional title — if omitted, PilotSwarm auto-generates one from the conversation after the first turn"),
                prompt: z.string().optional().describe("Initial message to send immediately after session creation (fire-and-forget)"),
                reasoning_effort: z.string().optional().describe("Reasoning effort for the session's model (e.g. low, medium, high)"),
                context_tier: z.string().optional().describe("Context-window tier for the session's model: 'default' (smaller window) or 'long_context'"),
                group_id: z.string().optional().describe("One of YOUR session groups to place the new session in (groups are private per-user organization; fails if the group is not yours)"),
                splash: z.string().optional().describe("Splash text shown in the portal UI (agent-bound sessions only)"),
                workspace_root: z.string().optional().describe("Session workspaces: a root name the deployment serves; the session works in that root"),
                workspace_folder: z.string().optional().describe("Session workspaces: a folder relative to workspace_root (needs workspace_root)"),
                toolsSandbox: toolsSandboxSelectionZod().optional(),
                ...identitySelectorShape,
            }).passthrough(),
        },
        async (args: Record<string, unknown>) => {
            const { model, agent, system_message, title, prompt, reasoning_effort, context_tier, group_id, splash, workspace_root, workspace_folder, toolsSandbox } = args as {
                model?: string; agent?: string; system_message?: string; title?: string; prompt?: string; reasoning_effort?: string;
                context_tier?: string; group_id?: string; splash?: string; workspace_root?: string; workspace_folder?: string;
                toolsSandbox?: any;
            };
            try {
                const selected = await readIdentityForCreate(ctx, args);
                if ("refused" in selected) return selected.refused;
                // The one name travels as identity: in Web mode the web client sends it only on the named create operation
                // and checks the echo; in direct mode the in-process writer binds it with the MCP bind context.
                const identity = {
                    ...selected.identity,
                    ...(ctx.webMode ? {} : { identityBindContext: { surface: "mcp", route: agent ? "agent" : "generic", ...(agent ? { agentName: agent } : {}) } }),
                };
                if (workspace_folder !== undefined && !workspace_root) {
                    return errorResult("workspace_folder needs workspace_root", {});
                }
                const workspace = workspace_root
                    ? { root: workspace_root, ...(workspace_folder !== undefined ? { folder: workspace_folder } : {}) }
                    : undefined;
                // system_message is a worker-side option with no Web API
                // carrier: the web client silently DROPS it (it is not sent
                // on the wire). Don't fail the creation — but never lie by
                // omission either: surface system_message_applied so the
                // caller knows the session runs WITHOUT their prompt.
                const systemMessageDropped = system_message !== undefined && ctx.webMode;

                const directOwner = !ctx.webMode && toolsSandbox !== undefined ? resolveDirectModeOwner(ctx) : undefined;
                let session;
                if (agent) {
                    if (system_message !== undefined && !ctx.webMode) {
                        // createSessionForAgent does not forward systemMessage,
                        // so route through createSession directly when the
                        // caller supplied a custom system message (direct mode
                        // only). The allowedAgentNames guard inside
                        // createSession still enforces the agent allowlist.
                        session = await ctx.client.createSession({
                            agentId: agent,
                            boundAgentName: agent,
                            model,
                            systemMessage: system_message,
                            ...(directOwner ? { owner: directOwner } : {}),
                            ...(workspace ? { workspace } : {}),
                            ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
                            ...identity,
                        } as any);
                    } else {
                        session = await ctx.client.createSessionForAgent(agent, {
                            model,
                            title,
                            reasoningEffort: reasoning_effort,
                            contextTier: context_tier,
                            groupId: group_id,
                            splash,
                            ...(directOwner ? { owner: directOwner } : {}),
                            ...(workspace ? { workspace } : {}),
                            ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
                            ...identity,
                        } as any);
                    }
                } else {
                    session = await ctx.client.createSession({
                        model,
                        ...(ctx.webMode ? {} : { systemMessage: system_message }),
                        reasoningEffort: reasoning_effort,
                        contextTier: context_tier,
                        groupId: group_id,
                        ...(directOwner ? { owner: directOwner } : {}),
                        ...(workspace ? { workspace } : {}),
                        ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
                        ...identity,
                    } as any);
                }

                // START-ID (T4): a create made for a confirmed personal caller releases its reference, and runs any follow-up,
                // only while that caller still holds. Otherwise: the safe 401 with no reference, nothing more, and the actions
                // already done in `completed`; the committed root stays as it is (no rename, prompt, delete or rebind).
                const completed: string[] = ["create"];
                const callerHolds = selected.callerHolds;
                const withheld = () => createWithheld(completed);

                // Persist title via management client (createSession doesn't accept title)
                if (title) {
                    if (!(await callerHolds())) return withheld();
                    try {
                        await ctx.mgmt.renameSession(session.sessionId, title);
                        completed.push("rename");
                    } catch {
                        // Best-effort — session still created
                    }
                }

                // Fire initial prompt if provided (non-blocking)
                let promptSent = false;
                if (prompt) {
                    if (!(await callerHolds())) return withheld();
                    try {
                        await session.send(prompt);
                        promptSent = true;
                        completed.push("prompt");
                    } catch {
                        // Best-effort — session still created
                    }
                }
                if (!(await callerHolds())) return withheld();

                // Cache the session object for later use by send_and_wait (only once the reference is released)
                sessionCache.set(session.sessionId, session);

                // Queue-and-monitor semantics: PilotSwarm is a durable async
                // system. Creation (and any initial prompt) is queued; the
                // session runs when a worker picks it up. No liveness
                // probing here — callers monitor the session directly via
                // get_session_detail (include: ['status']) or
                // get_session_events (wait: true).
                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify({
                                session_id: session.sessionId,
                                status: "created",
                                ...(systemMessageDropped && {
                                    system_message_applied: false,
                                    warning: "system_message has no Web API carrier and was NOT applied — bind the session to an agent whose definition carries the prompt, or run the MCP server in direct mode.",
                                }),
                                model: model ?? "default",
                                title: title ?? null,
                                ...(workspace ? { workspace } : {}),
                                ...((session as any)?.toolsSandbox !== undefined ? { toolsSandbox: (session as any).toolsSandbox } : {}),
                                ...(prompt !== undefined && {
                                    prompt_sent: promptSent,
                                    note: "Queued durably; monitor with get_session_detail (include: ['status']) or get_session_events (wait: true).",
                                }),
                            }),
                        },
                    ],
                };
            } catch (err: unknown) {
                const bound = await identityCreateResult(ctx, err);
                if (bound) return bound;
                const message = err instanceof Error ? err.message : String(err);
                return {
                    content: [{
                        type: "text" as const,
                        text: (err as any)?.code === "MODEL_AMBIGUOUS"
                            ? JSON.stringify({
                                error: message,
                                code: "MODEL_AMBIGUOUS",
                                candidates: Array.isArray((err as any)?.candidates) ? (err as any).candidates : [],
                            })
                            : isToolsSandboxCodedError(err, toolsSandbox !== undefined)
                                ? JSON.stringify(formatToolsSandboxError(err))
                                : `Error: ${message}`,
                    }],
                    isError: true,
                };
            }
        },
    );

    // 2. send_message — Fire-and-forget message to a session
    server.registerTool(
        "send_message",
        {
            title: "Send Message",
            description:
                "Send a fire-and-forget message to a PilotSwarm session. Pass client_message_ids to make the "
                + "message(s) cancellable later via cancel_pending_messages; enqueue_only queues without waking the session. "
                + "attachments references IMAGE artifacts already uploaded to this session (via upload_artifact) — "
                + "vision-capable models receive them as true image input.",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to send the message to"),
                message: z.string().describe("The message to send"),
                client_message_ids: z.array(z.string().min(1)).optional().describe("Caller-chosen ids for this message — required later by cancel_pending_messages"),
                enqueue_only: z.boolean().optional().describe("Queue the message without triggering processing (web mode only)"),
                attachments: z.array(z.object({ filename: z.string().min(1) })).max(4).optional()
                    .describe("Image artifacts of this session to show the model (upload first via upload_artifact; png/jpeg/gif/webp, ≤4 MB each)"),
            },
        },
        async ({ session_id, message, client_message_ids, enqueue_only, attachments }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                if (attachments && attachments.length > 0 && !ctx.api) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "attachments are only supported in Web API mode (refs are validated against the session's artifact store at the API edge)" }) }],
                        isError: true,
                    };
                }
                if (enqueue_only) {
                    if (!ctx.api) {
                        return {
                            content: [{ type: "text" as const, text: JSON.stringify({ error: "enqueue_only is only supported in Web API mode" }) }],
                            isError: true,
                        };
                    }
                    await ctx.web.ops.sendMessage({
                        sessionId: session_id,
                        prompt: message,
                        options: {
                            enqueueOnly: true,
                            ...(client_message_ids ? { clientMessageIds: client_message_ids } : {}),
                            ...(attachments && attachments.length > 0 ? { attachments } : {}),
                        },
                    });
                    return {
                        content: [
                            { type: "text" as const, text: JSON.stringify({ sent: true, enqueued: true, ...(client_message_ids ? { client_message_ids } : {}) }) },
                        ],
                    };
                }
                // Use cached PilotSwarmSession when available; fall back to
                // resumeSession() so a fresh session created via this MCP
                // server's create_session (which doesn't auto-boot the
                // orchestration unless a prompt was supplied) still works.
                // The bare ctx.mgmt.sendMessage(...) path requires an
                // already-live orchestration and throws otherwise — that
                // breaks the canonical "create then send" workflow.
                const session = sessionCache.get(session_id)
                    ?? await ctx.client.resumeSession(session_id);
                if (!sessionCache.has(session_id)) sessionCache.set(session_id, session);
                // attachments only reach here in web mode (rejected above for
                // direct); WebPilotSwarmSession.send accepts {filename} refs and
                // the API edge resolves them — cast because the static type here
                // is the direct-client union member.
                await session.send(message, (client_message_ids || (attachments && attachments.length > 0))
                    ? ({
                        ...(client_message_ids ? { clientMessageIds: client_message_ids } : {}),
                        ...(attachments && attachments.length > 0 ? { attachments } : {}),
                    } as never)
                    : undefined);
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ sent: true, ...(client_message_ids ? { client_message_ids } : {}) }) },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 3. send_and_wait — Send message and wait for response
    server.registerTool(
        "send_and_wait",
        {
            title: "Send and Wait",
            description: "Send a message to a PilotSwarm session and wait for the response. "
                + "attachments references IMAGE artifacts already uploaded to this session (via upload_artifact).",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to send the message to"),
                message: z.string().describe("The message to send"),
                timeout_ms: z.number().optional().describe("Timeout in milliseconds (default 120000)"),
                attachments: z.array(z.object({ filename: z.string().min(1) })).max(4).optional()
                    .describe("Image artifacts of this session to show the model (upload first via upload_artifact; png/jpeg/gif/webp, ≤4 MB each)"),
            },
        },
        async ({ session_id, message, timeout_ms, attachments }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                if (attachments && attachments.length > 0 && !ctx.api) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "attachments are only supported in Web API mode (refs are validated against the session's artifact store at the API edge)" }) }],
                        isError: true,
                    };
                }
                const timeout = timeout_ms ?? 120_000;
                // Use cached session object if available (preserves correct
                // orchestration creation path). Fall back to resumeSession()
                // for sessions created outside the MCP server.
                const session = sessionCache.get(session_id)
                    ?? await ctx.client.resumeSession(session_id);
                if (attachments && attachments.length > 0) {
                    // Web mode only (rejected above for direct) — see send_message.
                    await session.send(message, { attachments } as never);
                    const response = await session.wait(timeout);
                    return {
                        content: [{ type: "text" as const, text: response ?? "(no response)" }],
                    };
                }
                const response = await session.sendAndWait(message, timeout);
                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify({
                                response: response ?? null,
                                status: response !== undefined ? "completed" : "timeout",
                            }),
                        },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.toLowerCase().includes("timeout")) {
                    return {
                        content: [
                            { type: "text" as const, text: JSON.stringify({ error: "timeout" }) },
                        ],
                    };
                }
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 4. send_answer — Answer a pending input_required question
    server.registerTool(
        "send_answer",
        {
            title: "Send Answer",
            description: "Answer a pending input_required question in a PilotSwarm session",
            inputSchema: {
                session_id: sessionIdShape().describe("The session awaiting an answer"),
                answer: z.string().describe("The answer to provide"),
                expected_question: z.object({
                    question: z.string(),
                    iteration: z.number().int().nonnegative().optional(),
                }).optional().describe("The pendingQuestion returned by get_session_detail; binds the answer to that question rather than a later one."),
            },
        },
        async ({ session_id, answer, expected_question }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                await ctx.mgmt.sendAnswer(session_id, answer, {
                    expectedQuestion: expected_question ?? existing.pendingQuestion ?? null,
                });
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ sent: true }) },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 5. abort_session — Cancel a running session
    server.registerTool(
        "abort_session",
        {
            title: "Abort Session",
            description: "Cancel a running PilotSwarm session",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to abort"),
                reason: z.string().optional().describe("Optional reason for cancellation"),
            },
        },
        async ({ session_id, reason }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                await ctx.mgmt.cancelSession(session_id, reason);
                sessionCache.delete(session_id);
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ aborted: true }) },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 6. rename_session — Rename a session
    server.registerTool(
        "rename_session",
        {
            title: "Rename Session",
            description: "Rename a PilotSwarm session",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to rename"),
                title: z.string().min(1).max(512).describe("The new title for the session"),
            },
        },
        async ({ session_id, title }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                await ctx.mgmt.renameSession(session_id, title);
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ renamed: true }) },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // ── Session sharing (security model) ─────────────────────────────
    // Owner-or-admin operations; the server enforces and returns the authz
    // reason in the error when refused. Registered for all callers.
    // Web mode: dispatch through the API (server enforces). Direct mode
    // (admin/test-only): call the management client with POSITIONAL args —
    // its signatures are (sessionId, …), not a single params object.
    const callShare = async (op: string, params: Record<string, unknown>, positional: unknown[]) => {
        if (ctx.api) return ctx.api.call(op, params);
        return (ctx.mgmt as any)[op]?.(...positional);
    };
    const shareError = (err: unknown, session_id: string) => {
        const detail = err as { code?: unknown; status?: unknown; sharing?: unknown; identityId?: unknown; identityLabel?: unknown } | null;
        // A share refused by the session identity's policy keeps its typed decision and identity (the server sent them
        // only to a caller who may see the session).
        const sharing = detail?.sharing && typeof detail.sharing === "object" && (detail.sharing as { allowed?: unknown }).allowed === false
            ? detail.sharing : undefined;
        return {
            content: [{ type: "text" as const, text: JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
                session_id,
                ...(typeof detail?.code === "string" ? { code: detail.code } : {}),
                ...(typeof detail?.status === "number" ? { status: detail.status } : {}),
                ...(sharing ? {
                    sharing,
                    ...(typeof detail?.identityId === "string" ? { identity_id: detail.identityId } : {}),
                    ...(typeof detail?.identityLabel === "string" ? { identity_label: detail.identityLabel } : {}),
                } : {}),
            }) }],
            isError: true,
        };
    };

    server.registerTool(
        "set_session_visibility",
        {
            title: "Set Session Visibility",
            description:
                "Set the sharing level of a session's tree (owner or admin only): "
                + "'private' (only owner + admins), 'shared_read' (every user can view), "
                + "'shared_write' (every user can view and send). Applies to the whole sub-agent tree.",
            inputSchema: {
                session_id: sessionIdShape().describe("Session whose tree visibility to set"),
                visibility: z.enum(["private", "shared_read", "shared_write"]).describe("New visibility level"),
            },
        },
        async ({ session_id, visibility }) => {
            try {
                await callShare("setSessionVisibility", { sessionId: session_id, visibility }, [session_id, visibility]);
                return { content: [{ type: "text" as const, text: JSON.stringify({ session_id, visibility }) }] };
            } catch (err) { return shareError(err, session_id); }
        },
    );

    server.registerTool(
        "grant_session_share",
        {
            title: "Grant Session Share",
            description:
                "Grant a specific user read or write access to a session's tree (owner or admin only). "
                + "Refused with the reason in the error if you are not the owner/admin, or on a system session. "
                + "The grantee does NOT need to have signed in yet: list_known_users is only a lookup helper. "
                + "If the grantee's stable subject is unknown, pass their EMAIL as the subject — the grant "
                + "binds automatically the first time they sign in.",
            inputSchema: {
                session_id: sessionIdShape().describe("Session whose tree to share"),
                provider: z.string().describe("Grantee auth provider (e.g. 'entra', 'dev')"),
                subject: z.string().describe("Grantee stable subject id, or their email if they have never signed in"),
                access: z.enum(["read", "write"]).describe("Access level to grant"),
                email: z.string().nullish().describe("Optional grantee email for display"),
                display_name: z.string().nullish().describe("Optional grantee display name"),
            },
        },
        async ({ session_id, provider, subject, access, email, display_name }) => {
            try {
                const grantee = { provider, subject, email: email ?? null, displayName: display_name ?? null };
                await callShare("grantSessionShare",
                    { sessionId: session_id, user: grantee, access },
                    [session_id, grantee, access]);
                return { content: [{ type: "text" as const, text: JSON.stringify({ session_id, granted: { provider, subject, access } }) }] };
            } catch (err) { return shareError(err, session_id); }
        },
    );

    server.registerTool(
        "revoke_session_share",
        {
            title: "Revoke Session Share",
            description: "Revoke a user's targeted share on a session's tree (owner or admin only).",
            inputSchema: {
                session_id: sessionIdShape().describe("Session whose share to revoke"),
                provider: z.string().describe("Grantee auth provider"),
                subject: z.string().describe("Grantee stable subject id"),
            },
        },
        async ({ session_id, provider, subject }) => {
            try {
                await callShare("revokeSessionShare", { sessionId: session_id, user: { provider, subject } }, [session_id, { provider, subject }]);
                return { content: [{ type: "text" as const, text: JSON.stringify({ session_id, revoked: { provider, subject } }) }] };
            } catch (err) { return shareError(err, session_id); }
        },
    );

    server.registerTool(
        "list_session_shares",
        {
            title: "List Session Shares",
            description: "List the targeted user grants on a session's tree (owner or admin only).",
            inputSchema: {
                session_id: sessionIdShape().describe("Session whose shares to list"),
            },
        },
        async ({ session_id }) => {
            try {
                const shares = await callShare("listSessionShares", { sessionId: session_id }, [session_id]);
                return { content: [{ type: "text" as const, text: JSON.stringify({ session_id, shares: shares ?? [] }) }] };
            } catch (err) { return shareError(err, session_id); }
        },
    );

    server.registerTool(
        "list_known_users",
        {
            title: "List Known Users",
            description:
                "Directory of users who have signed in at least once (provider, subject, email, display name) — "
                + "a HELPER for resolving a grantee's stable subject by name/email before grant_session_share. "
                + "It is NOT an allowlist: grants may target someone who is not in this directory — even someone "
                + "who has never signed in. For such users pass their email as the subject; the grant binds "
                + "automatically when they first sign in.",
            inputSchema: {
                limit: z.number().int().min(1).max(2000).nullish().describe("Max entries to return (default 500)"),
            },
        },
        async ({ limit }) => {
            try {
                const users = ctx.api
                    ? await ctx.web.ops.listKnownUsers(limit != null ? { limit } : {})
                    : await (ctx.mgmt as any).listKnownUsers?.(limit != null ? { limit } : undefined);
                return { content: [{ type: "text" as const, text: JSON.stringify({ users: users ?? [] }) }] };
            } catch (err) {
                return {
                    content: [{ type: "text" as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
                    isError: true,
                };
            }
        },
    );

    // 7. list_sessions — List all sessions with status
    server.registerTool(
        "list_sessions",
        {
            title: "List Sessions",
            description:
                "List all PilotSwarm sessions with their current status, model, agent info, and parent/child relationships. " +
                "Use status_filter to narrow results (e.g. 'running', 'idle', 'waiting', 'completed', 'failed'). " +
                "viewer_group_id is YOUR private group placement for the session's tree (groups are per-user organization).",
            inputSchema: {
                status_filter: z
                    .string()
                    .optional()
                    .describe("Filter by status (running, idle, waiting, completed, failed, input_required)"),
                include_system: z
                    .boolean()
                    .optional()
                    .describe("Include system sessions like Sweeper Agent (default false)"),
                agent_id: z
                    .string()
                    .optional()
                    .describe("Filter by agent ID (e.g. 'sweeper', 'resourcemgr', or a custom agent name)"),
                limit: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe("Page size — switches to keyset pagination (fleet-scale listing). Response carries next_cursor."),
                cursor: z
                    .object({ updatedAt: z.number(), sessionId: z.string() })
                    .optional()
                    .describe("Keyset cursor from a previous page's next_cursor"),
                include_deleted: z
                    .boolean()
                    .optional()
                    .describe("Include soft-deleted sessions (paginated mode only)"),
            },
        },
        async ({ status_filter, include_system, agent_id, limit, cursor, include_deleted }) => {
            try {
                let page: { hasMore: boolean; nextCursor?: unknown } | null = null;
                let sessions: any[];
                if (limit !== undefined || cursor !== undefined || include_deleted !== undefined) {
                    const p = await ctx.mgmt.listSessionsPage({
                        limit,
                        cursor: cursor ?? null,
                        includeDeleted: include_deleted,
                    });
                    sessions = p.sessions;
                    page = { hasMore: p.hasMore, nextCursor: p.nextCursor };
                } else {
                    sessions = await ctx.mgmt.listSessions();
                }

                if (!include_system) {
                    sessions = sessions.filter((s: any) => !s.isSystem);
                }
                if (status_filter) {
                    const f = status_filter.toLowerCase();
                    sessions = sessions.filter((s: any) => s.status?.toLowerCase() === f);
                }
                if (agent_id) {
                    sessions = sessions.filter((s: any) => s.agentId === agent_id);
                }

                const data = sessions.map((s: any) => ({
                    session_id: s.sessionId,
                    session_kind: s.sessionKind ?? "agent",
                    title: s.title ?? null,
                    status: s.status,
                    orchestration_status: s.orchestrationStatus ?? null,
                    model: s.model ?? "default",
                    agent_id: s.agentId ?? null,
                    is_system: s.isSystem ?? false,
                    parent_session_id: s.parentSessionId ?? null,
                    viewer_group_id: s.viewerGroupId ?? null,
                    iterations: s.iterations ?? 0,
                    wait_reason: s.waitReason ?? null,
                    error: s.error ?? null,
                    pending_question: s.pendingQuestion ?? null,
                    ...(s.toolsSandbox !== undefined ? { toolsSandbox: s.toolsSandbox } : {}),
                    created_at: s.createdAt,
                    updated_at: s.updatedAt ?? null,
                }));

                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify(
                                {
                                    count: data.length,
                                    sessions: data,
                                    ...(page ? { has_more: page.hasMore, next_cursor: page.nextCursor ?? null } : {}),
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // Regenerate — epoch rebirth (proposal §4): archive + distill + rebuild
    // the Copilot transcript in place. Enqueue-then-observe: outcomes arrive
    // as session.regenerate_* events on the feed.
    server.registerTool(
        "regenerate_session",
        {
            title: "Regenerate Session",
            description:
                "Regenerate a session's context in place (epoch rebirth): the transcript is archived, "
                + "distilled into a resume package, and the underlying Copilot session is rebuilt fresh — "
                + "same session id; facts, artifacts, children, schedule, and chat history untouched. "
                + "Use when get_session_metrics footprint reads degraded. Owner or admin only. "
                + "Under AUTHZ_ADMIN_SCOPE=cluster, admins cannot regenerate other users' sessions; only the owner can. "
                + "Outcome arrives as session.regenerate_* events (watch get_session_events).",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to regenerate"),
                handoff: z.string().max(4000).optional().describe("Optional operator hint for the distiller"),
                instructions: z.string().max(4000).optional().describe("Optional distilling instructions — HOW to distill (e.g. 'preserve every SQL snippet verbatim')"),
                distill_mode: z.enum(["llm", "deterministic"]).optional().describe("Distillation mode: 'llm' (default — a distiller service session reads the whole archived transcript) or 'deterministic' (fast closure package, no LLM)"),
                distiller_model: z.string().optional().describe("Optional model override for the distiller (default: the cluster default model)"),
                force: z.boolean().optional().describe("Bypass the soft rate limits (cooldown / minimum age). Hard gates (system session, regen already in flight) still apply."),
            },
        },
        withToolErrors(async ({ session_id, handoff, instructions, distill_mode, distiller_model, force }) => {
            const session = await ctx.mgmt.getSession(session_id);
            if (!session) return errorResult("session not found", { session_id });
            const result = await (ctx.mgmt as any).regenerateSession(session_id, {
                ...(handoff ? { handoff } : {}),
                ...(instructions ? { instructions } : {}),
                ...(distill_mode ? { distillMode: distill_mode } : {}),
                ...(distiller_model ? { distillerModel: distiller_model } : {}),
                ...(force ? { force: true } : {}),
            });
            return jsonResult({
                accepted: true,
                attempt_id: result?.attemptId ?? null,
                note: "Applies at the next turn boundary; observe session.regenerate_* events for the outcome.",
            });
        }),
    );

    // 8. get_session_detail — Get detailed info for a single session
    server.registerTool(
        "get_session_detail",
        {
            title: "Get Session Detail",
            description:
                "Get detailed information for a specific PilotSwarm session including status, context usage, cron state, and pending questions. " +
                "Use 'include' to fetch additional data: 'status' for live orchestration status, 'response' for latest LLM response, 'dump' for full Markdown dump, 'footprint' for context/compaction health + sizes + assessment.",
            inputSchema: {
                session_id: sessionIdShape().describe("The session ID to inspect"),
                include: z
                    .array(z.enum(["status", "response", "dump", "footprint"]))
                    .optional()
                    .describe("Additional data to include: 'status' (orchestration status), 'response' (latest LLM response), 'dump' (full Markdown dump), 'footprint' (health assessment + sizes)"),
            },
        },
        async ({ session_id, include }) => {
            try {
                const session = await ctx.mgmt.getSession(session_id);
                if (!session) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }

                const result: Record<string, unknown> = { session };
                const includes = new Set(include ?? []);

                if (includes.has("status")) {
                    try {
                        result.orchestration_status = await ctx.mgmt.getSessionStatus(session_id);
                    } catch {
                        result.orchestration_status = null;
                    }
                }

                if (includes.has("response")) {
                    try {
                        result.latest_response = await ctx.mgmt.getLatestResponse(session_id);
                    } catch {
                        result.latest_response = null;
                    }
                }

                if (includes.has("dump")) {
                    try {
                        result.dump = await ctx.mgmt.dumpSession(session_id);
                    } catch {
                        result.dump = null;
                    }
                }

                if (includes.has("footprint")) {
                    try {
                        result.footprint = await ctx.mgmt.getSessionFootprint(session_id);
                    } catch (err: unknown) {
                        result.footprint = null;
                        result.footprint_error = err instanceof Error ? err.message : String(err);
                    }
                }

                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 9. delete_session — Delete a session
    server.registerTool(
        "delete_session",
        {
            title: "Delete Session",
            description: "Delete a PilotSwarm session",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to delete"),
            },
        },
        async ({ session_id }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                // mgmt.deleteSession routes through sendCommand and rejects
                // with "orchestration ... is not started (status=NotFound)"
                // for sessions whose orchestration was never registered (e.g.
                // create_session ran while no worker was active). Fall back
                // to client.deleteSession in that case — it soft-deletes the
                // CMS row directly and best-effort cancels the orchestration.
                if (existing.orchestrationStatus === "NotFound") {
                    await ctx.client.deleteSession(session_id);
                } else {
                    await ctx.mgmt.deleteSession(session_id);
                }
                sessionCache.delete(session_id);
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ deleted: true }) },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );

    // 10. get_session_events — Paginated CMS event stream with optional long-poll
    server.registerTool(
        "get_session_events",
        {
            title: "Get Session Events",
            description:
                "Read the CMS event stream for a session. Omit after_seq and before_seq for the latest page; pass " +
                "after_seq=0 for the first page (oldest first) or after_seq>0 for forward pagination, before_seq for " +
                "backward history paging, event_types for server-side filtering, or wait=true to long-poll.",
            inputSchema: {
                session_id: sessionIdShape().describe("The session to read events for"),
                after_seq: z.number().optional().describe("Forward paging cursor: omit for the latest page; pass 0 for the first page (oldest events first) or >0 for events after this CMS sequence number"),
                before_seq: z.number().optional().describe("Return events BEFORE this sequence number (backward history paging; mutually exclusive with after_seq/wait)"),
                event_types: z.array(z.string()).optional().describe("Server-side filter to these event types (e.g. chat transcript paging)"),
                limit: z.number().optional().describe("Max events to return (default 50)"),
                wait: z.boolean().optional().describe("If true, long-poll until new events or status change arrives"),
                wait_timeout_ms: z.number().optional().describe("Long-poll timeout in ms (default 30000)"),
                after_version: z.number().optional().describe("For wait mode: block until customStatusVersion exceeds this value"),
            },
        },
        async ({ session_id, after_seq, before_seq, event_types, limit, wait, wait_timeout_ms, after_version }) => {
            try {
                const existing = await ctx.mgmt.getSession(session_id);
                if (!existing) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "session not found", session_id }) }],
                        isError: true,
                    };
                }
                const eventLimit = limit ?? 50;

                if (before_seq !== undefined && (after_seq !== undefined || wait)) {
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({ error: "before_seq is mutually exclusive with after_seq and wait" }) }],
                        isError: true,
                    };
                }

                // Backward history paging — a plain read, no long-poll.
                if (before_seq !== undefined) {
                    const events = await ctx.mgmt.getSessionEventsBefore(session_id, before_seq, eventLimit, event_types);
                    const oldestSeq = events.length > 0
                        ? Math.min(...events.map((e: any) => e.seq ?? 0))
                        : before_seq;
                    return {
                        content: [{
                            type: "text" as const,
                            text: JSON.stringify({ events, oldest_seq: oldestSeq, count: events.length }, null, 2),
                        }],
                    };
                }

                let statusChange: unknown = undefined;

                if (wait) {
                    const timeoutMs = wait_timeout_ms ?? 30_000;
                    // If after_version not provided, fetch current version first
                    let version = after_version;
                    if (version === undefined) {
                        try {
                            const status = await ctx.mgmt.getSessionStatus(session_id);
                            version = (status as any)?.customStatusVersion ?? 0;
                        } catch {
                            version = 0;
                        }
                    }
                    try {
                        statusChange = await ctx.mgmt.waitForStatusChange(
                            session_id,
                            version!,
                            1_000,
                            timeoutMs,
                        );
                    } catch {
                        // Timeout or error — still return whatever events exist
                    }
                }

                const events = await ctx.mgmt.getSessionEvents(session_id, after_seq, eventLimit, event_types);
                const latestSeq = events.length > 0
                    ? Math.max(...events.map((e: any) => e.seq ?? 0))
                    : (after_seq ?? 0);

                const result: Record<string, unknown> = {
                    events,
                    latest_seq: latestSeq,
                    count: events.length,
                };
                if (statusChange !== undefined) {
                    result.status_change = statusChange;
                }

                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text" as const, text: `Error: ${msg}` }],
                    isError: true,
                };
            }
        },
    );
}
