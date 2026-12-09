/**
 * How a session's agent reads in the session details (web) and the session
 * summary (terminal): its name, then the published package and version its
 * latest turn ran (`session.agentPackage`, migration 0106), so a person can
 * see whether a re-upload reached the session.
 *
 *   azure-ai-conductor · azure-ai-engineer 1.4.2
 *
 * Without a version the package's SHA256 prefix stands in for it. A session
 * whose agent is not from a published package shows only the agent name.
 */
export function sessionAgentPackageLabel(agentPackage) {
    const name = typeof agentPackage?.name === "string" ? agentPackage.name.trim() : "";
    if (!name) return "";
    const version = typeof agentPackage.version === "string" ? agentPackage.version.trim() : "";
    const revision = typeof agentPackage.revision === "string" ? agentPackage.revision.slice(0, 12) : "";
    const which = version || revision;
    return which ? `${name} ${which}` : name;
}

export function sessionAgentLabel(session) {
    const agent = typeof session?.agentId === "string" ? session.agentId.trim() : "";
    if (!agent) return "";
    const pkg = sessionAgentPackageLabel(session?.agentPackage);
    return pkg ? `${agent} · ${pkg}` : agent;
}
