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
 *   are not a person: identity sessions are refused IDENTITY_SESSION_DENIED with
 *   one constant answer that a missing or unreadable session gets too, so the
 *   answer does not tell whether an identity session exists (SEC-8).
 */
export function identityCallerFor(input: { webMode: boolean; transport?: string | null; credentialKind?: string | null }): boolean {
    return input.webMode === true
        && (input.transport ?? "stdio") === "stdio"
        && input.credentialKind === "user";
}

export const IDENTITY_SESSION_CALLER_REQUIRED = "IDENTITY_SESSION_CALLER_REQUIRED";
export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
/**
 * Non-HTTP callers without a person (direct mode, static token): the one answer for an identity
 * session, a missing session and a session whose identity cannot be read. Constants only — no
 * session id — so it is byte-identical whichever of the three it is (SEC-8, no existence oracle).
 */
export const SESSION_UNREACHABLE_MESSAGE =
    `${IDENTITY_SESSION_DENIED}: session not found, or reachable only through its owner's own login (stdio MCP with --api-url)`;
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
 * session, a missing session and one whose identity cannot be read are all
 * refused with the same constant IDENTITY_SESSION_DENIED answer (no session id
 * in it), so a missing id and a hidden identity session are indistinguishable.
 *
 * Listings leave identity sessions out in both cases, and a listing page's
 * next cursor is taken from the last row the caller is shown, never from a
 * hidden one. Call before any tool is registered.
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

    // Whether the guard (not the tool) answers for this session: identity, missing or unreadable.
    // HTTP answers through the user-auth step, other callers with SESSION_UNREACHABLE_MESSAGE.
    // A loose argument (agent_id) that is not session-shaped is an agent name when missing.
    const guardAnswers = async (ref: SessionRef): Promise<boolean> => {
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

    // Non-HTTP: one answer for every refusal, built from constants only (SEC-8): byte-identical for an
    // identity session, a missing session and one whose identity cannot be read.
    const unreachableToolResult = () => errorResult(SESSION_UNREACHABLE_MESSAGE, { code: IDENTITY_SESSION_DENIED });
    const unreachableError = () => Object.assign(new Error(SESSION_UNREACHABLE_MESSAGE), { code: IDENTITY_SESSION_DENIED });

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
                    if (await guardAnswers(ref)) {
                        await userAuth(name, ref.id, a);
                        return userAuthToolResult();
                    }
                }
                return handler(...a);
            }
            for (const ref of sessionRefsIn(args)) {
                if (await guardAnswers(ref)) return unreachableToolResult();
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
                            if (await guardAnswers({ id: String(sessionId), loose: false })) {
                                await userAuth(`resource:${resourceName}`, String(sessionId), [variables, ...rest]);
                                throw new UserAuthNotImplementedError();
                            }
                            continue;
                        }
                        if (await guardAnswers({ id: String(sessionId), loose: false })) throw unreachableError();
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
        mgmt.listSessionsPage = (opts?: any, ...rest: any[]) => visibleSessionsPage(
            (cursor) => listSessionsPage({ ...(opts ?? {}), cursor }, ...rest),
            opts,
            (row: any) => row?.identityMode !== "user",
        );
    }
}

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const sameCursor = (a: any, b: any) => Boolean(a && b && a.updatedAt === b.updatedAt && a.sessionId === b.sessionId);

/**
 * One listing page of the rows `keep` lets the caller see (SEC-8/SEC-9). The next cursor comes from
 * the last row returned, never from a hidden row (a hidden identity session's id must not leave in it).
 * Visibility is applied BEFORE has-more / the cursor are decided: the source is read page by page, its
 * own cursors kept internal, until `limit + 1` visible rows are known or the source is exhausted, so a
 * tail of only hidden rows answers exactly like the end of the list. No visible row is skipped or
 * repeated across pages. A source cursor that does not advance counts as exhausted.
 */
export async function visibleSessionsPage(
    fetchPage: (cursor: any) => Promise<any>,
    opts: { limit?: unknown; cursor?: unknown } | null | undefined,
    keep: (row: any) => boolean,
): Promise<any> {
    const requested = Number(opts?.limit);
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(Math.trunc(requested), MAX_PAGE_LIMIT)) : DEFAULT_PAGE_LIMIT;
    const visible: any[] = [];
    let cursor: any = opts?.cursor ?? null;
    let first: any = null;
    scan: for (;;) {
        const page = await fetchPage(cursor);
        if (!page || !Array.isArray(page.sessions)) {
            if (!first) return page; // not a page shape this guard knows: as the source answered
            break;
        }
        first ??= page;
        for (const row of page.sessions as any[]) {
            if (!keep(row)) continue;
            visible.push(row);
            if (visible.length > limit) break scan;
        }
        const next = page.hasMore === true ? page.nextCursor : null;
        if (!next || sameCursor(next, cursor)) break;
        cursor = next;
    }
    const hasMore = visible.length > limit;
    const sessions = visible.slice(0, limit);
    const last = sessions[sessions.length - 1];
    const { nextCursor: _hidden, ...rest } = first;
    return {
        ...rest,
        sessions,
        hasMore,
        ...(hasMore ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}),
    };
}

const hiddenListings = new WeakSet<object>();
