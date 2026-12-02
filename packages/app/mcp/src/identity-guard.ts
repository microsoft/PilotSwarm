import type { ServerContext } from "./context.js";
import { errorResult } from "./util/respond.js";

/**
 * Identity sessions over MCP (WO-DEV-6). A session bound to a person is
 * reachable only by that person through their own authenticated path. Over
 * MCP that is stdio + --api-url + the person's cached login, where the Web
 * API takes the owner from the bearer. Direct mode (service store), a static
 * PILOTSWARM_API_TOKEN and the shared-key HTTP transport are not a person and
 * are refused; they are never mapped to a service identity.
 */
export function identityCallerFor(input: { webMode: boolean; transport?: string | null; credentialKind?: string | null }): boolean {
    return input.webMode === true
        && (input.transport ?? "stdio") === "stdio"
        && input.credentialKind === "user";
}

export const IDENTITY_SESSION_CALLER_REQUIRED = "IDENTITY_SESSION_CALLER_REQUIRED";
export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";

const SESSION_ID_KEY = /(^|_)session_id$|^agent_id$/;
const SESSION_IDS_KEY = /(^|_)session_ids$|^agent_ids$/;

function sessionIdsIn(args: unknown): string[] {
    if (!args || typeof args !== "object") return [];
    const ids: string[] = [];
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (SESSION_ID_KEY.test(key) && typeof value === "string" && value) ids.push(value);
        if (SESSION_IDS_KEY.test(key) && Array.isArray(value)) {
            for (const v of value) if (typeof v === "string" && v) ids.push(v);
        }
    }
    return ids;
}

const notFound = (err: any) => err?.status === 404 || err?.statusCode === 404 || err?.code === "NOT_FOUND";

/**
 * Wraps server.registerTool so that, without a per-user caller, every tool
 * call that names a session is checked first: an identity session (or one
 * whose identity cannot be read) is refused before the tool runs. A missing
 * session falls through so the tool keeps its own not-found answer.
 * Call before any tool is registered.
 */
export function guardIdentityContact(
    server: { registerTool: (...args: any[]) => any; registerResource?: (...args: any[]) => any },
    ctx: Pick<ServerContext, "identityCaller" | "mgmt">,
): void {
    if (ctx.identityCaller === true) return;
    const mgmt = ctx.mgmt as any;
    const getSession = mgmt.getSession.bind(mgmt);

    // Returns a refusal message, or null when the session may be reached.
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
            for (const sessionId of sessionIdsIn(a[0])) {
                const refusal = await refusalFor(sessionId);
                if (refusal) return errorResult(refusal, { code: IDENTITY_SESSION_DENIED, session_id: sessionId });
            }
            return handler(...a);
        };
        return register(name, spec, guarded);
    };

    // Resource templates name a session as {id}: refuse the read before it runs.
    if (typeof server.registerResource === "function") {
        const registerResource = server.registerResource.bind(server);
        server.registerResource = (...args: any[]) => {
            const handler = args[args.length - 1];
            if (typeof handler === "function") {
                args[args.length - 1] = async (uri: unknown, variables?: Record<string, unknown>, ...rest: any[]) => {
                    const id = variables?.id;
                    for (const sessionId of Array.isArray(id) ? id : id === undefined ? [] : [id]) {
                        const refusal = await refusalFor(String(sessionId));
                        if (refusal) throw Object.assign(new Error(refusal), { code: IDENTITY_SESSION_DENIED });
                    }
                    return handler(uri, variables, ...rest);
                };
            }
            return registerResource(...args);
        };
    }

    // Listings leave identity sessions out: their ids and titles are not shown to a caller who is not their person.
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
