// The { default, user } registry for the local (vitest, src) suites, as an ordinary deployment registers it with
// registerIdentity(). Same as registerRunAsMeIdentities() in identity-registry.mjs, on the src modules.
import { registerIdentity, registerInteractionPolicy, ambientProvider, ownerTokenBrokerProvider } from "../../src/identity-registry.ts";
import { identityPlatformRefusal } from "../../src/identity-base.ts";
import { sessionInteractionPermits, userSessionSettings } from "../../src/user-session-settings.ts";

export function registerRunAsMeIdentities() {
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({
        id: "user", label: "Run as me", provider: ownerTokenBrokerProvider(),
        policy: {
            ownerBound: true, sharing: "private",
            canBind: (principal) => identityPlatformRefusal(process.env) === null
                && typeof principal?.provider === "string" && principal.provider.trim() !== ""
                && typeof principal?.subject === "string" && principal.subject.trim() !== "",
        },
    });
    const asParty = (party) => party.ownerBound
        ? { identityMode: "user", identity: party.principal ?? null, rootSessionId: party.rootSessionId }
        : { identityMode: "default" };
    registerInteractionPolicy(
        (caller, target) => (sessionInteractionPermits(asParty(caller), asParty(target), userSessionSettings())
            ? "allow" : { refuse: "IDENTITY_INTERACTION_REFUSED" }),
        { refusalCodes: ["IDENTITY_INTERACTION_REFUSED"], version: "test-run-as-me-v1" },
    );
}
