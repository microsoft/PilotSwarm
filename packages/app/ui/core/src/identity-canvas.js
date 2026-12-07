/**
 * HTML from a Run as me session is never rendered (Security RB-1, F1). Its canvases and HTML artifact previews show
 * the page source as text, so the browser never parses it as a document and nothing in it can run, load or navigate.
 * Kept free of imports so the browser test can load it as a plain script.
 */
export const IDENTITY_HTML_SOURCE_NOTICE =
    "Preview is off in Run as me sessions. This is the page source; download the file to open it elsewhere.";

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

/**
 * The frame policy for HTML from this session (canvas or artifact preview). Only a session the catalog positively
 * reports as managed gets the scripted frame; a Run as me session, one the page has not loaded, or one with a
 * missing or unknown identity mode gets the source view.
 */
export function canvasFramePolicy(session) {
    return session?.identityMode === "managed" ? SCRIPTED : RESTRICTED;
}
