// Test helper: the CLI is given gate endpoints and host shims for MCP servers, never their definitions. This maps a
// session's CLI copy back to what each entry stands for (SessionManager.describeMcpLaunch): an HTTP endpoint's published
// URL, configured headers and credential target; an unclaimed STDIO ticket's launch definition (command, args, env with
// the session's relay socket and ticket), so a test can assert the effective definition a session is bound to.
export function cliMcpView(manager, servers) {
    if (!servers) return servers;
    const out = {};
    for (const [name, cfg] of Object.entries(servers)) {
        const launch = manager.describeMcpLaunch?.(cfg);
        if (!launch) { out[name] = cfg; continue; }
        const { canonicalId: _c, credentialTarget: _t, transport, ...definition } = launch;
        const { command: _cmd, args: _args, env: _env, ...rest } = cfg;
        out[name] = transport === "stdio" ? { ...rest, ...definition } : { ...cfg, ...definition };
    }
    return out;
}
