/** Compatibility: the Entra token profile now lives in the Entra provider. */
export {
    IDENTITY_TOKEN_TENANT_ID_ENV,
    IDENTITY_TOKEN_CLIENT_ID_ENV,
    IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED,
    identityTokenProfile,
    type IdentityTokenProfile,
} from "./identity-providers/entra.js";
