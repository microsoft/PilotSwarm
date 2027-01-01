/**
 * A fixed, non-echoing label for an authentication failure. Recognized upstream
 * (jose) error codes map to literal labels; everything else maps to one fixed
 * fallback. The upstream code, name or message is never returned.
 */
const LABELS = new Map([
    ["ERR_JWT_EXPIRED", "token-expired"],
    ["ERR_JWT_CLAIM_VALIDATION_FAILED", "token-claim-invalid"],
    ["ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "token-signature-invalid"],
    ["ERR_JWS_INVALID", "token-malformed"],
    ["ERR_JWT_INVALID", "token-malformed"],
    ["ERR_JOSE_NOT_SUPPORTED", "token-unsupported"],
    ["ERR_JOSE_ALG_NOT_ALLOWED", "token-alg-not-allowed"],
    ["ERR_JWKS_NO_MATCHING_KEY", "jwks-key-not-found"],
    ["ERR_JWKS_MULTIPLE_MATCHING_KEYS", "jwks-key-not-found"],
    ["ERR_JWKS_INVALID", "jwks-invalid"],
    ["ERR_JWKS_TIMEOUT", "jwks-timeout"],
]);
const FALLBACK = "auth-failed";

export function authErrorClass(error) {
    const code = error !== null && typeof error === "object" ? error.code : undefined;
    return (typeof code === "string" && LABELS.get(code)) || FALLBACK;
}
