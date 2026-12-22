/**
 * The frame policy for session HTML (canvases and HTML artifact previews). A regular (managed) session renders in the
 * scripted sandbox. An owner-bound user session renders in the scripted sandbox only when its own identity declares
 * canvas scripts (registerIdentity policy.features.canvasScripts: true, sent in the bootstrap as
 * userSessions.canvasScriptIdentities and kept as state.ui.canvasScriptIdentities). Without that permission (another
 * identity's, an unknown or missing identity id, a malformed list, or the UI state not yet loaded) its HTML is shown as
 * page source text, like a session the page has not loaded or one with a missing or unknown identity mode: the browser
 * never parses it, so nothing can load, navigate or reach the network.
 * Every policy that does not render carries the notice the source view shows.
 * Kept free of imports so the browser test can load it as a plain script.
 */
export const IDENTITY_HTML_SOURCE_NOTICE =
    "Preview is off until this session is loaded. This is the page source; download the file to open it elsewhere.";

export const HTML_SOURCE_NO_FRAME_NOTICE =
    "Preview is off for this session. This is the page source; download the file to open it elsewhere.";

const RESTRICTED = Object.freeze({
    restricted: true, rendered: false, bridges: false, liveData: false, notice: IDENTITY_HTML_SOURCE_NOTICE,
});
const SOURCE_ONLY = Object.freeze({
    restricted: true, rendered: false, bridges: false, liveData: false, notice: HTML_SOURCE_NO_FRAME_NOTICE,
});
const SCRIPTED = Object.freeze({
    restricted: false,
    rendered: true,
    // Same sandbox contract as artifact previews: no allow-same-origin.
    sandbox: "allow-scripts allow-popups allow-popups-to-escape-sandbox",
    allow: "autoplay *",
    bridges: true,
    liveData: true,
});

/**
 * Scripted for a default-identity session; for an owner-bound user session scripted when its identityId is in
 * `ui.canvasScriptIdentities`, source text otherwise; restricted (source text) for anything else.
 */
export function canvasFramePolicy(session, ui) {
    if (session?.identityMode === "default") return SCRIPTED;
    if (session?.identityMode === "user") {
        const id = session.identityId;
        const allowed = Array.isArray(ui?.canvasScriptIdentities) ? ui.canvasScriptIdentities : [];
        return typeof id === "string" && id !== "" && allowed.includes(id) ? SCRIPTED : SOURCE_ONLY;
    }
    return RESTRICTED;
}
