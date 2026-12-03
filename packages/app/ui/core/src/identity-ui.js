/** WO-DEV-19: shared "Run as me" (identity session) helpers for the portal and the host. */
// WO-DEV-19: plain status text for identity refusals (identity-portal-ux.md). The code stays on ui.statusCode.
export const IDENTITY_CREATE_OPTION_REFUSED = "Run as me sessions cannot use this create option. The session was not created.";
export const IDENTITY_SHARE_REFUSED = "This session cannot be shared.";

export function identityRefusalText(error) {
    const code = error?.code;
    const status = Number(error?.status);
    if (code === "IDENTITY_SESSIONS_DISABLED") return "Run as me is unavailable on this deployment. The session was not created.";
    if (code === "IDENTITY_SESSION_DENIED") {
        return status === 400 ? IDENTITY_CREATE_OPTION_REFUSED : "This action is not allowed for the signed-in owner.";
    }
    if (code === "IDENTITY_FACTS_DISABLED") return "The fact store is off in this Run as me session.";
    return null;
}

/** Identity ("Run as me") sessions are never shared; every other session follows the usual sharing rules. */
export function sessionAllowsSharing(session) {
    return session?.identityMode !== "user";
}
