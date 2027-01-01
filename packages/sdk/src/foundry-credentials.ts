/**
 * Workload-identity auth for Azure AI Foundry (Cognitive Services) providers.
 */

import type { TokenCredential } from "@azure/identity";
import { assertNoStampCredentialInIdentityTree } from "./identity-stamp-guard.js";
import { serviceCredential } from "./service-credential.js";

export const FOUNDRY_AAD_SCOPE = "https://cognitiveservices.azure.com/.default";

let cachedCredential: TokenCredential | null = null;

function getCredential(): TokenCredential {
    // The service credential (configureServiceCredential), else DefaultAzureCredential.
    if (!cachedCredential) cachedCredential = serviceCredential("Foundry service credential");
    return cachedCredential;
}

export function _setFoundryAadCredentialForTests(credential: TokenCredential | null): void {
    cachedCredential = credential;
}

export function foundryBearerTokenProvider(
    deps: { credential?: TokenCredential } = {},
): () => Promise<string> {
    return async () => {
        // The user-tree guard runs before every token request, also when the credential is already cached.
        assertNoStampCredentialInIdentityTree("Foundry service credential");
        const token = await (deps.credential ?? getCredential()).getToken(FOUNDRY_AAD_SCOPE);
        if (!token?.token) {
            throw new Error(
                "Failed to acquire an AAD token for Azure Cognitive Services "
                + `(scope ${FOUNDRY_AAD_SCOPE}). Verify the service credential (DefaultAzureCredential unless `
                + "configureServiceCredential() set one) can authenticate the worker and its identity has the 'Cognitive Services "
                + "OpenAI User' role on the Foundry account.",
            );
        }
        return token.token;
    };
}
