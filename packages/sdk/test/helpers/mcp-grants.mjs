// Test helper for relay transport tests that drive the identity relay directly (no STDIO host in front of it): a live
// call grant as the worker's STDIO host issues one for an authorized credentialed call (mcp-call-grants.ts), with the
// executor the caller's current row resolves. The relay checks the grant and decides the row again itself. The end-to-end
// grant path (host issues, process echoes, relay checks) is mcp-stdio-executor.test.mjs.
import { issueMcpCallGrant } from "../../dist/mcp-call-grants.js";
import { mcpToolPolicyGeneration } from "../../dist/identity-registry.js";
import { mcpToolIdentityDecision } from "../../dist/tool-identity-check.js";
import { FIXTURE_RESOURCE_KEY } from "../support/identity-token-fixture.mjs";

export function callGrant({ sessionId, server, tool, caller = "user", owner = null, target = FIXTURE_RESOURCE_KEY }) {
    const decision = mcpToolIdentityDecision({ server, tool, callerIdentityId: caller });
    const executor = decision.ok ? decision.runAsIdentityId : caller;
    return { grant: issueMcpCallGrant({ sessionId, server, hostGeneration: 1, policyGeneration: mcpToolPolicyGeneration(), method: tool,
        executor, owner, target }), tool };
}

const toolOf = (frame) => { try { return JSON.parse(frame.body)?.params?.name ?? "relay_probe"; } catch { return "relay_probe"; } };

/** A relay request frame with its call's grant and method (a frame that already names one is left as it is). */
export function withGrant(frame, binding) {
    return frame && typeof frame.method === "string" && !Object.hasOwn(frame, "grant") ? { ...frame, ...callGrant({ ...binding, tool: toolOf(frame) }) } : frame;
}
