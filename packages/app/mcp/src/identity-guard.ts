import type { ServerContext } from "./context.js";
import { DEFAULT_IDENTITY_MODE } from "pilotswarm-sdk";
import { errorResult } from "./util/respond.js";
import { SESSION_ID_SHAPE } from "./session-id.js";
import { currentPersonalCaller } from "./personal.js";
export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const SESSION_UNREACHABLE_MESSAGE = `${IDENTITY_SESSION_DENIED}: session not found or unavailable over MCP`;

// Arguments that name a session. `agent_id` / `agent_or_session_id` usually carry an agent name
// (list_sessions filter, system agents) and only sometimes a session id: they are "loose".
const SESSION_ID_KEY = /(^|_)session_id$|^workflow_id$|^run_again_of$/;
const SESSION_IDS_KEY = /(^|_)session_ids$/;
const LOOSE_ID_KEY = /^agent_id$|^agent_or_session_id$/;
const LOOSE_IDS_KEY = /^agent_ids$/;
// Arguments that ask for identity sessions themselves (create identity_mode "user", or an identity filter).
const IDENTITY_REQUEST_KEY = /(^|_)identity(_mode|_only)?$|^include_identity(_sessions)?$/;
// START-ID: tools that read their own identity selector in the refusal order; their selector values are names, never
// "user" mode flags here (a registered name "user" is an ordinary name). Their session-id arguments are still guarded.
const SELF_CHECKED_SELECTOR_TOOLS: ReadonlySet<string> = new Set(["create_session", "create_session_for_workflow"]);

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

/** Apply the same pre-handler refusal on every transport. */
export function guardIdentityContact(
    server: { registerTool: (...args: any[]) => any; registerResource?: (...args: any[]) => any },
    ctx: Pick<ServerContext, "mgmt"> & Parameters<typeof currentPersonalCaller>[0],
): void {
    const mgmt = ctx.mgmt as any;
    const getSession = mgmt.getSession.bind(mgmt);
    // REQ16 section M, guard lift (a): a personal pilotswarm auth login in Web API mode, confirmed by the portal's
    // /auth/me personSignedIn, reaches its OWN owner-bound sessions. Nothing else changes: another person's owner-bound session,
    // any other identity and every non-personal connection stay unreachable here (the portal also checks each call).
    // Finding 1: the caller is decided per request (currentPersonalCaller): only while the credential is still on the
    // account /auth/me confirmed. Any change, absence or error drops the lift for that request.
    type Caller = { provider: string; subject: string } | null;
    const ownAsMe = (row: any, caller: Caller): boolean => Boolean(caller) && row?.identityMode === "user"
        && row?.owner?.provider === caller!.provider && row?.owner?.subject === caller!.subject;
    const visibleRow = (row: any, caller: Caller): boolean => row?.identityMode === DEFAULT_IDENTITY_MODE || ownAsMe(row, caller);

    // Whether the guard (not the tool) answers for this session: identity, missing or unreadable.
    // A loose argument (agent_id) that is not session-shaped is an agent name when missing.
    const guardAnswers = async (ref: SessionRef, caller: Caller): Promise<boolean> => {
        let view: any;
        try {
            view = await getSession(ref.id);
        } catch (err) {
            if (notFound(err)) return !ref.loose || SESSION_ID_SHAPE.test(ref.id);
            return true;
        }
        if (!view) return !ref.loose || SESSION_ID_SHAPE.test(ref.id);
        // "user", or any identity mode this server does not know (fail closed), except the personal caller's own owner-bound sessions.
        return !visibleRow(view, caller);
    };

    const unreachableToolResult = () => errorResult(SESSION_UNREACHABLE_MESSAGE, { code: IDENTITY_SESSION_DENIED });
    const unreachableError = () => Object.assign(new Error(SESSION_UNREACHABLE_MESSAGE), { code: IDENTITY_SESSION_DENIED });

    const register = server.registerTool.bind(server);
    server.registerTool = (name: string, spec: unknown, handler: (...a: any[]) => Promise<any>) => {
        const guarded = async (...a: any[]) => {
            // Tools with an input schema get (args, extra); tools without one get (extra) only.
            const args = a.length >= 2 || !(a[0] as any)?.requestInfo ? a[0] : undefined;
            const refs = sessionRefsIn(args);
            const asksIdentity = !SELF_CHECKED_SELECTOR_TOOLS.has(name) && requestsIdentity(args);
            const caller = asksIdentity || refs.length > 0 ? await currentPersonalCaller(ctx) : null;
            if (asksIdentity && !caller) return unreachableToolResult();
            for (const ref of refs) {
                if (await guardAnswers(ref, caller)) return unreachableToolResult();
            }
            return handler(...a);
        };
        return register(name, spec, guarded);
    };

    // Resource templates name a session as {id}: check the read before it runs.
    if (typeof server.registerResource === "function") {
        const registerResource = server.registerResource.bind(server);
        server.registerResource = (...args: any[]) => {
            const handler = args[args.length - 1];
            if (typeof handler === "function") {
                args[args.length - 1] = async (uri: unknown, variables?: Record<string, unknown>, ...rest: any[]) => {
                    const id = variables?.id;
                    const ids = Array.isArray(id) ? id : id === undefined ? [] : [id];
                    const caller = ids.length > 0 ? await currentPersonalCaller(ctx) : null;
                    for (const sessionId of ids) {
                        if (await guardAnswers({ id: String(sessionId), loose: false }, caller)) throw unreachableError();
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
    const hide = (rows: any, caller: Caller) => Array.isArray(rows) ? rows.filter((r: any) => visibleRow(r, caller)) : rows;
    if (typeof mgmt.listSessions === "function") {
        const listSessions = mgmt.listSessions.bind(mgmt);
        mgmt.listSessions = async (...a: any[]) => {
            const rows = await listSessions(...a);
            return hide(rows, await currentPersonalCaller(ctx));
        };
    }
    if (typeof mgmt.listSessionsPage === "function") {
        const listSessionsPage = mgmt.listSessionsPage.bind(mgmt);
        mgmt.listSessionsPage = async (opts?: any, ...rest: any[]) => {
            const caller = await currentPersonalCaller(ctx);
            return visibleSessionsPage(
                (cursor) => listSessionsPage({ ...(opts ?? {}), cursor }, ...rest),
                opts,
                (row: any) => visibleRow(row, caller),
            );
        };
    }
}

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const sameCursor = (a: any, b: any) => Boolean(a && b && a.updatedAt === b.updatedAt && a.sessionId === b.sessionId);

/**
 * One listing page of the rows `keep` lets the caller see. The next cursor comes from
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
