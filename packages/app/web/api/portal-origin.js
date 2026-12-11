/**
 * The portal's own origin for one request, and the exact-Origin check the
 * canvas comment route and comment socket delivery use (design "Comment
 * Operations", request rules).
 *
 * The portal origin is the origin the request was addressed to: its scheme
 * and host. Behind a proxy these are the forwarded ones (the server trusts
 * its proxy, `trust proxy`), so the check works in bearer and proxy
 * deployments alike. A browser page on another site cannot set the
 * forwarded headers: they are not CORS-safelisted, so the request needs a
 * preflight, which the API refuses. Works on an Express request and on the
 * raw request of a WebSocket upgrade.
 */

function firstValue(raw) {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return "";
    return value.split(",")[0].trim();
}

function canonicalOrigin(value) {
    try {
        const origin = new URL(String(value)).origin;
        return origin === "null" ? null : origin;
    } catch {
        return null;
    }
}

/** The origin this request was addressed to, or null. */
export function requestPortalOrigin(req) {
    const headers = req?.headers || {};
    const host = firstValue(headers["x-forwarded-host"]) || firstValue(headers.host);
    if (!host) return null;
    const forwardedProto = firstValue(headers["x-forwarded-proto"]).toLowerCase();
    const proto = forwardedProto === "https" || forwardedProto === "http"
        ? forwardedProto
        : (req?.socket?.encrypted || req?.connection?.encrypted ? "https" : "http");
    return canonicalOrigin(`${proto}://${host}`);
}

/**
 * Whether the request's Origin header is exactly the portal origin. A
 * missing Origin, the opaque "null" (a sandboxed canvas frame), another
 * site, or a non-canonical spelling fails.
 */
export function isPortalOrigin(req) {
    const header = req?.headers?.origin;
    if (typeof header !== "string" || !header || header === "null") return false;
    if (canonicalOrigin(header) !== header) return false;
    return requestPortalOrigin(req) === header;
}
