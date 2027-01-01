/**
 * REQ16 section M: whether this MCP server acts for a signed-in person. Only a personal `pilotswarm auth login` in Web
 * API mode over stdio (one person's own process), confirmed by the portal's /auth/me personSignedIn, lifts MCP's owner-bound
 * restriction (personalCaller). Every other connection (a static PILOTSWARM_API_TOKEN, a shared HTTP transport, a
 * no-auth deployment) asks the portal to treat it as no person (nonPersonal), which the portal honours only to
 * restrict. Direct mode never lifts it.
 */
export interface McpPersonalMode {
    /** Send x-pilotswarm-non-personal on every Web API request. */
    nonPersonal: boolean;
    /** The verified caller whose own owner-bound sessions MCP may reach; null keeps MCP's owner-bound restriction. */
    personalCaller: { provider: string; subject: string } | null;
}

export function mcpPersonalMode(input: {
    webMode: boolean;
    personalLogin: boolean;
    transport?: string;
    /** The personal credential's pinned account (MSAL homeAccountId, oid.tid) when /auth/me answered. */
    accountKey?: string | null;
    me?: { personSignedIn?: unknown; principal?: { provider?: unknown; subject?: unknown; tenantId?: unknown } | null } | null;
}): McpPersonalMode {
    const personalConnection = input.webMode === true && input.personalLogin === true && (input.transport ?? "stdio") === "stdio";
    const provider = input.me?.principal?.provider;
    const subject = input.me?.principal?.subject;
    const tenantId = input.me?.principal?.tenantId;
    // Finding 1: /auth/me confirms the pinned account itself (its oid.tid), never another principal.
    const confirmed = personalConnection && input.me?.personSignedIn === true
        && typeof provider === "string" && provider !== "" && typeof subject === "string" && subject !== ""
        && typeof tenantId === "string" && tenantId !== "" && typeof input.accountKey === "string"
        && input.accountKey === `${subject}.${tenantId}`;
    return {
        nonPersonal: !personalConnection,
        personalCaller: confirmed ? { provider: provider as string, subject: subject as string } : null,
    };
}

/**
 * REQ16 Finding 1: the personal caller for THIS request. The lift holds only while the credential's current account
 * is the account /auth/me confirmed at startup; a different, missing or unreadable account drops it (fail closed), and
 * another account gets nothing personal in this run.
 */
export async function currentPersonalCaller(ctx: {
    personalCaller?: { provider: string; subject: string } | null;
    personalAccountKey?: string | null;
    credentialAccountKey?: (() => Promise<string | null>) | null;
}): Promise<{ provider: string; subject: string } | null> {
    const caller = ctx?.personalCaller;
    if (!caller || typeof caller.provider !== "string" || typeof caller.subject !== "string") return null;
    if (typeof ctx.personalAccountKey !== "string" || ctx.personalAccountKey === "" || typeof ctx.credentialAccountKey !== "function") return null;
    let current: unknown;
    try { current = await ctx.credentialAccountKey(); } catch { return null; }
    return current === ctx.personalAccountKey ? { provider: caller.provider, subject: caller.subject } : null;
}
