/**
 * UX-2: the base URL of a call made as the user, for the approval card, the approval record and the tool audit row.
 *
 * Scheme, host and path only. The query string and fragment are dropped (never masked), userinfo is dropped, and
 * each path segment keeps only unreserved characters; every other character is percent-encoded. The result is capped
 * at IDENTITY_BASE_URL_MAX characters and marked with "…". The request body is never an input.
 */
export const IDENTITY_BASE_URL_MAX = 512;

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function encodeSegment(segment: string): string {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { decoded = segment; }
    let out = "";
    for (const ch of decoded) {
        if (UNRESERVED.test(ch)) { out += ch; continue; }
        for (const byte of Buffer.from(ch, "utf8")) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    return out;
}

/** The sanitized base URL, or "" when the input is not an http(s) URL. */
export function identityBaseUrl(raw: unknown): string {
    if (typeof raw !== "string" || !raw) return "";
    let url: URL;
    try { url = new URL(raw); } catch { return ""; }
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const path = url.pathname.split("/").map(encodeSegment).join("/");
    const base = `${url.protocol}//${url.host.toLowerCase()}${path}`;
    if (base.length <= IDENTITY_BASE_URL_MAX) return base;
    // Cut, never leaving half a percent escape behind.
    return `${base.slice(0, IDENTITY_BASE_URL_MAX - 1).replace(/%[0-9A-F]?$/, "")}…`;
}

/** True when a value already has the base URL's shape: no query, no fragment, within the cap. */
export function isIdentityBaseUrl(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= IDENTITY_BASE_URL_MAX
        && /^https?:\/\/[^/?#@\s]+(?:\/[A-Za-z0-9\-._~%/]*)?…?$/.test(value);
}
