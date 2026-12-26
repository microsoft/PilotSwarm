// The { default, user } registry for the local (vitest, src) suites, as an ordinary deployment registers it with
// registerIdentity(). Same as registerRunAsMeIdentities() in identity-registry.mjs, on the src modules.
import {
    registerIdentity, registerInteractionPolicy, ambientProvider, ownerTokenBrokerProvider, identityRegistry, admitIdentityRoot, rootIdentityBinding,
} from "../../src/identity-registry.ts";
import { legacyIdentityPins } from "../../src/identity-sessions.ts";
import { identityPlatformRefusal } from "../../src/identity-base.ts";
import { sessionInteractionPermits } from "../../src/user-session-settings.ts";

export function registerRunAsMeIdentities({ userFeatures, interaction = "open" } = {}) {
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({
        id: "user", label: "Run as me", provider: ownerTokenBrokerProvider(),
        policy: {
            ownerBound: true, sharing: "private",
            ...(userFeatures ? { features: userFeatures } : {}),
            canBind: (principal) => identityPlatformRefusal(process.env) === null
                && typeof principal?.provider === "string" && principal.provider.trim() !== ""
                && typeof principal?.subject === "string" && principal.subject.trim() !== "",
        },
    });
    const asParty = (party) => party.ownerBound
        ? { identityMode: "user", identity: party.principal ?? null, rootSessionId: party.rootSessionId }
        : { identityMode: "default" };
    registerInteractionPolicy(
        (caller, target) => (sessionInteractionPermits(asParty(caller), asParty(target), { interaction })
            ? "allow" : { refuse: "IDENTITY_INTERACTION_REFUSED" }),
        { refusalCodes: ["IDENTITY_INTERACTION_REFUSED"], version: "test-run-as-me-v1" },
    );
}

/**
 * The catalog options of an owner-bound root created through the normal admission, as PilotSwarmClient.createSession
 * does it: the sealed registry resolves and bind-checks the { identityMode: "user" } selector for `opts.owner`, and the
 * admission is issued for exactly this session and identity. Never a trusted bootstrap.
 */
export function admittedUserRoot(sessionId, opts) {
    const owner = opts.owner;
    const principal = owner?.provider && owner?.subject ? { provider: String(owner.provider), subject: String(owner.subject) } : null;
    const bound = identityRegistry().resolveCreate({ identityMode: "user" }, principal, { surface: "sdk", route: "generic" },
        { legacyPins: legacyIdentityPins() });
    return { ...opts, identityMode: "user", identityId: bound.id, identityPin: rootIdentityBinding(bound.id)?.identityPin ?? null,
        identityAdmission: admitIdentityRoot(sessionId, bound.id) };
}
