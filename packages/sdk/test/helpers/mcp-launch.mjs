// Test helper: the CLI is given gate endpoints for HTTP MCP servers, never their definitions. This maps a session's
// CLI copy back to what each HTTP entry stands for (SessionManager.describeMcpLaunch: the published URL, configured
// headers and credential target), so a test can assert the effective server definition a session is bound to.
export function cliMcpView(manager, servers) {
    if (!servers) return servers;
    const out = {};
    for (const [name, cfg] of Object.entries(servers)) {
        const launch = manager.describeMcpLaunch?.(cfg);
        if (!launch) { out[name] = cfg; continue; }
        const { canonicalId: _c, credentialTarget: _t, transport: _x, ...definition } = launch;
        out[name] = { ...cfg, ...definition };
    }
    return out;
}
