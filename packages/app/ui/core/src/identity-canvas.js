/**
 * The frame policy for session HTML (canvases and HTML artifact previews). A regular (managed) session renders in the
 * scripted sandbox. A Run as me session renders in the scripted sandbox only when the deployment allows canvas scripts
 * in Run as me sessions (PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS, sent in the bootstrap as userSessions.canvasScripts and
 * kept as state.ui.userSessionCanvasScripts); otherwise it renders static, in a sandbox that runs no script. A session
 * the page has not loaded, or one with a missing or unknown identity mode, fails closed: the page source is shown as
 * text and the browser never parses it.
 * Kept free of imports so the browser test can load it as a plain script.
 */
export const IDENTITY_HTML_SOURCE_NOTICE =
    "Preview is off until this session is loaded. This is the page source; download the file to open it elsewhere.";

const RESTRICTED = Object.freeze({ restricted: true, rendered: false, bridges: false, liveData: false });
const SCRIPTED = Object.freeze({
    restricted: false,
    rendered: true,
    // Same sandbox contract as artifact previews: no allow-same-origin.
    sandbox: "allow-scripts allow-popups allow-popups-to-escape-sandbox",
    allow: "autoplay *",
    bridges: true,
    liveData: true,
});

// No script runs: an empty sandbox attribute applies every restriction.
const STATIC = Object.freeze({ restricted: false, rendered: true, sandbox: "", bridges: false, liveData: false });

/**
 * Scripted for a default-identity session; for a Run as me session scripted when `ui.userSessionCanvasScripts` is true, static
 * otherwise; restricted for anything else.
 */
export function canvasFramePolicy(session, ui) {
    if (session?.identityMode === "default") return SCRIPTED;
    if (session?.identityMode === "user") return ui?.userSessionCanvasScripts === true ? SCRIPTED : STATIC;
    return RESTRICTED;
}
