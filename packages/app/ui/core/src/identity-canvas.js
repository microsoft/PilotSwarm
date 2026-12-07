/**
 * The frame policy for session HTML (canvases and HTML artifact previews). A session with a known identity mode,
 * managed or Run as me, renders in the scripted sandbox. A session the page has not loaded, or one with a missing or
 * unknown identity mode, fails closed: the page source is shown as text and the browser never parses it.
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

const KNOWN_IDENTITY_MODES = new Set(["managed", "user"]);

/** Scripted for a loaded session whose identity mode is known (managed or user); restricted otherwise. */
export function canvasFramePolicy(session) {
    return KNOWN_IDENTITY_MODES.has(session?.identityMode) ? SCRIPTED : RESTRICTED;
}
