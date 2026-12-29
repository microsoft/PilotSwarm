// A made-up deployment: what a PilotSwarm deployment writes to have its own logical identities. It uses only the
// public exports. Loaded by the worker and the portal before they start. DEPLOYMENT picks a variant.
import * as sdk from "pilotswarm-sdk";

const variant = process.env.DEPLOYMENT ?? "full";
// Amber's sharing level; its own words are for the refusals of a private or read-only one.
const amberSharing = { "amber-read": "read", "amber-allowed": "allowed" }[variant] ?? "private";
export const ALL = ["house", "robot", "amber"];

if (variant !== "none") {
    sdk.registerIdentity({ id: "house", label: "House", description: "The building's own key.", provider: sdk.ambientProvider(), default: true, policy: { sharing: "allowed" } });
    if (variant !== "without-robot") {
        // Only Alice may choose Robot.
        sdk.registerIdentity({ id: "robot", label: "Robot", description: "The night shift's key.", provider: sdk.ambientProvider(),
            policy: { sharing: "allowed", canBind: (person) => person?.subject === "alice" } });
    }
    sdk.registerIdentity({ id: "amber", label: "Amber", description: "The visitor's own key.", provider: sdk.ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: amberSharing,
            ...(amberSharing === "allowed" ? {} : { sharingDisabledReason: amberSharing === "read" ? "Amber is for reading." : "Amber stays private." }),
            session: { nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false, skills: "byName", workflowBinding: false, agents: "eligible" } } });
    // House and Robot may write to each other across trees; nothing crosses to or from Amber.
    sdk.registerInteractionPolicy((a, b) => (a.ownerBound || b.ownerBound) && a.rootSessionId !== b.rootSessionId ? { refuse: "HOUSE_RULES" } : "allow",
        { refusalCodes: ["HOUSE_RULES"], version: "1", canMessage: ({ senderIdentityId, targetIdentityId }) => senderIdentityId !== "amber" && targetIdentityId !== "amber" });
}

const only = (...ids) => ids.filter((id) => variant !== "without-robot" || id !== "robot");
export function declareTools() {
    if (variant === "none") return;
    sdk.declareToolIdentity("tool:as_caller", { runAs: "inherit" });
    sdk.declareToolIdentity("tool:as_house", { runAs: "house", visibleTo: only("robot", "amber") });
    sdk.declareToolIdentity("tool:switched_off", { runAs: "inherit", visibleTo: [] });
    sdk.declareMcpToolIdentities({
        desk: { tools: { read_note: { runAs: "house" }, write_note: { runAs: variant === "stdio-conflict" ? "inherit" : "house", visibleTo: only("house", "robot") } } },
        wire: { tools: { lookup: { runAs: "house", visibleTo: only("house", "robot") }, publish: { runAs: "house", visibleTo: ["house"] } } },
    });
    if (variant === "unknown-identity") sdk.declareToolIdentity("tool:other", { runAs: "inherit", visibleTo: ["nobody-registered"] });
}
