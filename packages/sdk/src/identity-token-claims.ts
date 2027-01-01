/** Compatibility: the delegated-token claim check now lives in the Entra provider. */
export {
    IDENTITY_TOKEN_CLAIMS_REFUSED,
    identityTokenClaimsOf,
    checkDelegatedTokenClaims,
} from "./identity-providers/entra.js";
