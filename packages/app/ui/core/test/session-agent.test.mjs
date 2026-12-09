import test from "node:test";
import assert from "node:assert/strict";
import { sessionAgentLabel, sessionAgentPackageLabel } from "../src/session-agent.js";

const SHA = "0123456789abcdef".repeat(4);

test("the agent row names the package version the session's latest turn ran", () => {
    assert.equal(sessionAgentLabel({ agentId: "triager", agentPackage: { name: "fixture-kit", version: "1.1.0", revision: SHA } }),
        "triager · fixture-kit 1.1.0");
    // Without a version, the SHA256 prefix tells two uploads apart.
    assert.equal(sessionAgentLabel({ agentId: "triager", agentPackage: { name: "fixture-kit", revision: SHA } }),
        "triager · fixture-kit 0123456789ab");
    assert.equal(sessionAgentPackageLabel({ name: "fixture-kit" }), "fixture-kit");
});

test("an agent that is not from a published package, and no agent, read as before", () => {
    assert.equal(sessionAgentLabel({ agentId: "sweeper" }), "sweeper");
    assert.equal(sessionAgentLabel({ agentId: "sweeper", agentPackage: { name: "  " } }), "sweeper");
    assert.equal(sessionAgentLabel({ agentPackage: { name: "fixture-kit", version: "1.0.0" } }), "");
    assert.equal(sessionAgentLabel(null), "");
    assert.equal(sessionAgentPackageLabel(null), "");
});
