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
export function guardIdentityContact(server: { registerTool: (...args: any[]) => any }, ctx: Pick<ServerContext, "identityCaller" | "mgmt">): void {
    if (ctx.identityCaller === true) return;
    const register = server.registerTool.bind(server);
    server.registerTool = (name: string, spec: unknown, handler: (...a: any[]) => Promise<any>) => {
        const guarded = async (...a: any[]) => {
            for (const sessionId of sessionIdsIn(a[0])) {
                let view: any;
                try {
                    view = await (ctx.mgmt as any).getSession(sessionId);
                } catch (err) {
                    if (notFound(err)) continue;
                    return errorResult(`${IDENTITY_SESSION_DENIED}: could not confirm session ${sessionId} is not an identity session`, { code: IDENTITY_SESSION_DENIED, session_id: sessionId });
                }
                if (view?.identityMode === "user") {
                    return errorResult(`${IDENTITY_SESSION_DENIED}: session ${sessionId} is bound to a person and is reachable only through their own login (stdio MCP with --api-url)`, { code: IDENTITY_SESSION_DENIED, session_id: sessionId });
                }
            }
            return handler(...a);
        };
        return register(name, spec, guarded);
    };
}
