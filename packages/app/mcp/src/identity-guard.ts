import type { ServerContext } from "./context.js";
import { errorResult } from "./util/respond.js";
import { SESSION_ID_SHAPE } from "./session-id.js";
import {
    authenticateIdentityUser,
    USER_AUTH_NOT_IMPLEMENTED,
    USER_AUTH_NOT_IMPLEMENTED_MESSAGE,
    UserAuthNotImplementedError,
} from "pilotswarm-sdk";

/**
 * Identity sessions over MCP (WO-DEV-6, WO-DEV-7). A session bound to a person
 * is reachable only by that person through their own authenticated path.
 *
 * - stdio + --api-url + the person's cached login: the Web API takes the owner
 *   from the bearer; this guard does not intercept.
 * - Hosted HTTP MCP (shared key): a supported surface for identity sessions,
 *   but every identity-session operation goes through the per-request
 *   user-auth step (pilotswarm-sdk authenticateIdentityUser). In S1 that step
 *   always refuses USER_AUTH_NOT_IMPLEMENTED; it never runs under the shared
 *   key or a service identity, and a missing or unreadable session answers the
 *   same, so the answer does not tell whether an identity session exists.
 * - Direct mode (service store) and a static PILOTSWARM_API_TOKEN over stdio
 *   are not a person: identity sessions are refused IDENTITY_SESSION_DENIED.
 */
export function identityCallerFor(input: { webMode: boolean; transport?: string | null; credentialKind?: string | null }): boolean {
    return input.webMode === true
        && (input.transport ?? "stdio") === "stdio"
        && input.credentialKind === "user";
}

export const IDENTITY_SESSION_CALLER_REQUIRED = "IDENTITY_SESSION_CALLER_REQUIRED";
export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export { USER_AUTH_NOT_IMPLEMENTED, USER_AUTH_NOT_IMPLEMENTED_MESSAGE };

/** Whether a context serves the hosted HTTP MCP transport (anything but stdio; absent means stdio). */
export function isHttpTransport(transport: string | null | undefined): boolean {
    return (transport ?? "stdio") !== "stdio";
}

// Arguments that name a session. `agent_id` / `agent_or_session_id` usually carry an agent name
// (list_sessions filter, system agents) and only sometimes a session id: they are "loose".
const SESSION_ID_KEY = /(^|_)session_id$|^workflow_id$|^run_again_of$/;
const SESSION_IDS_KEY = /(^|_)session_ids$/;
const LOOSE_ID_KEY = /^agent_id$|^agent_or_session_id$/;
const LOOSE_IDS_KEY = /^agent_ids$/;
// Arguments that ask for identity sessions themselves (create identity_mode "user", or an identity filter).
const IDENTITY_REQUEST_KEY = /(^|_)identity(_mode|_only)?$|^include_identity(_sessions)?$/;

interface SessionRef { id: string; loose: boolean }

function sessionRefsIn(args: unknown): SessionRef[] {
    if (!args || typeof args !== "object" || Array.isArray(args)) return [];
    const refs: SessionRef[] = [];
    const add = (value: unknown, loose: boolean) => {
        if (typeof value === "string" && value) refs.push({ id: value, loose });
    };
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (LOOSE_ID_KEY.test(key)) add(value, true);
        else if (SESSION_ID_KEY.test(key)) add(value, false);
        if ((SESSION_IDS_KEY.test(key) || LOOSE_IDS_KEY.test(key)) && Array.isArray(value)) {
            for (const v of value) add(v, LOOSE_IDS_KEY.test(key));
        }
    }
    // A session named inside a nested argument: workflow_definition start { rerun_from: { workflow_id } }.
    const rerunFrom = (args as Record<string, unknown>).rerun_from;
    if (rerunFrom && typeof rerunFrom === "object" && !Array.isArray(rerunFrom)) {
        add((rerunFrom as Record<string, unknown>).workflow_id, false);
    }
    return refs;
}

function requestsIdentity(args: unknown): boolean {
    if (!args || typeof args !== "object" || Array.isArray(args)) return false;
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (IDENTITY_REQUEST_KEY.test(key) && (value === "user" || value === true)) return true;
    }
    return false;
}

const notFound = (err: any) => err?.status === 404 || err?.statusCode === 404 || err?.code === "NOT_FOUND";

/**
 * The raw Authorization header of the request a handler is serving. The MCP SDK passes
 * `extra.requestInfo.headers` (lower-cased names) as the handler's last argument on the
 * HTTP transport. Read only to hand to the user-auth step; never logged.
 */
function authorizationOf(handlerArgs: unknown[]): string | null {
    for (let i = handlerArgs.length - 1; i >= 0; i--) {
        const headers = (handlerArgs[i] as any)?.requestInfo?.headers;
        if (!headers || typeof headers !== "object") continue;
        const value = typeof headers.get === "function" ? headers.get("authorization") : headers.authorization;
        if (typeof value === "string") return value;
        if (Array.isArray(value) && typeof value[0] === "string") return value[0];
        return null;
    }
    return null;
}

/**
 * Wraps server.registerTool / registerResource so that, without a per-user
 * caller, every call that names a session is checked before it runs.
 *
 * HTTP transport: an identity session, a missing session, or one whose
 * identity cannot be read goes to the user-auth step and gets its one answer;
 * so does a request for identity sessions themselves (create identity_mode
 * "user"). Ordinary sessions run as before under the shared key.
 *
 * Other non-person callers (stdio direct mode, static token): an identity
 * session (or one whose identity cannot be read) is refused
 * IDENTITY_SESSION_DENIED; a missing session falls through to the tool's own
 * not-found (such callers hold the store credential or a service token).
 *
 * Listings leave identity sessions out in both cases. Call before any tool is registered.
 */
export function guardIdentityContact(
    server: { registerTool: (...args: any[]) => any; registerResource?: (...args: any[]) => any },
    ctx: Pick<ServerContext, "identityCaller" | "mgmt"> & { transport?: string | null },
): void {
    const http = isHttpTransport(ctx.transport);
    // The person's own stdio login is not intercepted: the Web API enforces the owner. Over HTTP
    // there is no such caller, whatever the context says.
    if (ctx.identityCaller === true && !http) return;
    const mgmt = ctx.mgmt as any;
    const getSession = mgmt.getSession.bind(mgmt);

    // HTTP: whether the user-auth step must answer for this session: identity, missing or unreadable.
    // A loose argument (agent_id) that is not session-shaped is an agent name when missing.
    const needsUserAuth = async (ref: SessionRef): Promise<boolean> => {
        let view: any;
        try {
            view = await getSession(ref.id);
        } catch (err) {
            if (notFound(err)) return !ref.loose || SESSION_ID_SHAPE.test(ref.id);
            return true;
        }
        if (!view) return !ref.loose || SESSION_ID_SHAPE.test(ref.id);
        // "user", or any identity mode this server does not know (fail closed).
        return typeof view.identityMode === "string" && view.identityMode !== "managed";
    };

    // The user-auth step, once per request with that request's own Authorization header. In S1 it
    // always refuses; should it ever answer ok here, the call still does not run under the shared
    // key: running as the authenticated person is the next slice's job, so the guard fails closed.
    const userAuth = async (operation: string, sessionId: string | null, handlerArgs: unknown[]): Promise<void> => {
        await authenticateIdentityUser({
            surface: "http-mcp",
            authorization: authorizationOf(handlerArgs),
            treeId: null,
            sessionId,
            operation,
        });
    };
    // One answer for every refusal, built from constants only: byte-identical whatever the session.
    const userAuthToolResult = () => errorResult(USER_AUTH_NOT_IMPLEMENTED_MESSAGE, { code: USER_AUTH_NOT_IMPLEMENTED });

    // Non-HTTP: returns a refusal message, or null when the session may be reached.
    const refusalFor = async (sessionId: string): Promise<string | null> => {
        let view: any;
        try {
            view = await getSession(sessionId);
        } catch (err) {
            if (notFound(err)) return null;
            return `${IDENTITY_SESSION_DENIED}: could not confirm session ${sessionId} is not an identity session`;
        }
        return view?.identityMode === "user"
            ? `${IDENTITY_SESSION_DENIED}: session ${sessionId} is bound to a person and is reachable only through their own login (stdio MCP with --api-url)`
            : null;
    };

    const register = server.registerTool.bind(server);
    server.registerTool = (name: string, spec: unknown, handler: (...a: any[]) => Promise<any>) => {
        const guarded = async (...a: any[]) => {
            // Tools with an input schema get (args, extra); tools without one get (extra) only.
            const args = a.length >= 2 || !(a[0] as any)?.requestInfo ? a[0] : undefined;
            if (http) {
                if (requestsIdentity(args)) {
                    await userAuth(name, null, a);
                    return userAuthToolResult();
                }
                for (const ref of sessionRefsIn(args)) {
                    if (await needsUserAuth(ref)) {
                        await userAuth(name, ref.id, a);
                        return userAuthToolResult();
                    }
                }
                return handler(...a);
            }
            for (const ref of sessionRefsIn(args)) {
                const refusal = await refusalFor(ref.id);
                if (refusal) return errorResult(refusal, { code: IDENTITY_SESSION_DENIED, session_id: ref.id });
            }
            return handler(...a);
        };
        return register(name, spec, guarded);
    };

    // Resource templates name a session as {id}: check the read before it runs.
    if (typeof server.registerResource === "function") {
        const registerResource = server.registerResource.bind(server);
        server.registerResource = (...args: any[]) => {
            const resourceName = String(args[0]);
            const handler = args[args.length - 1];
            if (typeof handler === "function") {
                args[args.length - 1] = async (uri: unknown, variables?: Record<string, unknown>, ...rest: any[]) => {
                    const id = variables?.id;
                    for (const sessionId of Array.isArray(id) ? id : id === undefined ? [] : [id]) {
                        if (http) {
                            if (await needsUserAuth({ id: String(sessionId), loose: false })) {
                                await userAuth(`resource:${resourceName}`, String(sessionId), [variables, ...rest]);
                                throw new UserAuthNotImplementedError();
                            }
                            continue;
                        }
                        const refusal = await refusalFor(String(sessionId));
                        if (refusal) throw Object.assign(new Error(refusal), { code: IDENTITY_SESSION_DENIED });
                    }
                    return handler(uri, variables, ...rest);
                };
            }
            return registerResource(...args);
        };
    }

    // Listings leave identity sessions out: their ids and titles are not shown to a caller who is not
    // their person. Once per management client: the HTTP transport builds a server per MCP session on
    // one shared context, and the wrappers must not stack.
    if (hiddenListings.has(mgmt)) return;
    hiddenListings.add(mgmt);
    const hide = (rows: any) => Array.isArray(rows) ? rows.filter((r: any) => r?.identityMode !== "user") : rows;
    if (typeof mgmt.listSessions === "function") {
        const listSessions = mgmt.listSessions.bind(mgmt);
        mgmt.listSessions = async (...a: any[]) => hide(await listSessions(...a));
    }
    if (typeof mgmt.listSessionsPage === "function") {
        const listSessionsPage = mgmt.listSessionsPage.bind(mgmt);
        mgmt.listSessionsPage = async (...a: any[]) => {
            const page = await listSessionsPage(...a);
            return page && Array.isArray(page.sessions) ? { ...page, sessions: hide(page.sessions) } : page;
        };
    }
}

const hiddenListings = new WeakSet<object>();
