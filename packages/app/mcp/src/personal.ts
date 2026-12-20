/**
 * REQ16 section M: whether this MCP server acts for a signed-in person. Only a personal `pilotswarm auth login` in Web
 * API mode over stdio (one person's own process), confirmed by the portal's /auth/me personSignedIn, lifts MCP's As Me
 * restriction (personalCaller). Every other connection (a static PILOTSWARM_API_TOKEN, a shared HTTP transport, a
 * no-auth deployment) asks the portal to treat it as no person (nonPersonal), which the portal honours only to
 * restrict. Direct mode never lifts it.
 */
export interface McpPersonalMode {
    /** Send x-pilotswarm-non-personal on every Web API request. */
    nonPersonal: boolean;
    /** The verified caller whose own As Me sessions MCP may reach; null keeps MCP's As Me restriction. */
    personalCaller: { provider: string; subject: string } | null;
}

export function mcpPersonalMode(input: {
    webMode: boolean;
    personalLogin: boolean;
    transport?: string;
    me?: { personSignedIn?: unknown; principal?: { provider?: unknown; subject?: unknown } | null } | null;
}): McpPersonalMode {
    const personalConnection = input.webMode === true && input.personalLogin === true && (input.transport ?? "stdio") === "stdio";
    const provider = input.me?.principal?.provider;
    const subject = input.me?.principal?.subject;
    const confirmed = personalConnection && input.me?.personSignedIn === true
        && typeof provider === "string" && provider !== "" && typeof subject === "string" && subject !== "";
    return {
        nonPersonal: !personalConnection,
        personalCaller: confirmed ? { provider: provider as string, subject: subject as string } : null,
    };
}
