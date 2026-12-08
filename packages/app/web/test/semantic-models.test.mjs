import test from "node:test";
import assert from "node:assert/strict";
import { connectSemanticModel, createSemanticModel, parsePowerBiModelLink, saveSemanticModel, semanticModelConnectionPrompt } from "../src/semantic-models/powerbi.js";

const workspace = "11111111-2222-3333-4444-555555555555";
const modelId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const tenant = "99999999-8888-7777-6666-555555555555";
const url = `https://app.powerbi.com/groups/${workspace}/datasets/${modelId}/details`;
const model = () => createSemanticModel({ name: "Sales", url });

test("Power BI and Fabric links yield the exact ConnectFabric request, without tracking or credentials", () => {
    for (const host of ["app.powerbi.com", "app.fabric.microsoft.com"]) {
        for (const kind of ["datasets", "semanticModels"]) {
            const parsed = parsePowerBiModelLink(` https://${host}/groups/${workspace}/${kind}/${modelId.toUpperCase()}/details?ctid=${tenant}&experience=power-bi&access_token=discard `);
            assert.deepEqual(parsed.request, { operation: "ConnectFabric", workspaceId: workspace, semanticModelId: modelId, tenantName: tenant });
            assert.equal(parsed.url, `https://${host}/groups/${workspace}/datasets/${modelId}/details?ctid=${tenant}`);
            assert.equal(parsed.id, `${tenant}:${workspace}:${modelId}`);
        }
    }
    assert.deepEqual(parsePowerBiModelLink(url).request, { operation: "ConnectFabric", workspaceId: workspace, semanticModelId: modelId });
    assert.equal(parsePowerBiModelLink(url.replace("/details", "")).id, model().id);
});

test("refuses ambiguous, non-model, credential-bearing and untrusted links", () => {
    for (const bad of [
        "", "not a url", url.replace("https:", "http:"), url.replace("app.powerbi.com", "app.powerbi.com.example.com"),
        url.replace("app.powerbi.com", "user:password@app.powerbi.com"), url.replace("app.powerbi.com", "app.powerbi.com:8443"),
        url.replace("/datasets/", "/reports/"), url.replace(workspace, "me"), url.replace(modelId, "not-a-guid"),
        `${url}#fragment`, `${url}?ctid=`, `${url}?ctid=bad`, `${url}?ctid=${tenant}&ctid=${tenant}`,
        `https://app.powerbi.com/links/short-id`, `https://app.powerbi.com/groups/${workspace}/list`,
    ]) assert.throws(() => parsePowerBiModelLink(bad), Error, bad);
});

test("add/edit preserve identities and reject duplicates, invalid names and excessive lists", () => {
    const saved = saveSemanticModel([], model());
    assert.throws(() => saveSemanticModel(saved, { ...model(), url: url.replace("app.powerbi.com", "app.fabric.microsoft.com") }), /already saved/);
    const edited = saveSemanticModel(saved, { ...model(), name: "Forecast", serverName: "powerbi-authoring-local" }, saved[0].id);
    assert.equal(edited[0].name, "Forecast");
    assert.equal(edited[0].id, saved[0].id);
    assert.equal(saved[0].name, "Sales");
    assert.throws(() => saveSemanticModel([], model(), saved[0].id), /removed/);
    assert.throws(() => saveSemanticModel(Array.from({ length: 50 }, (_, i) => ({ id: String(i) })), model()), /50/);
    for (const name of ["", "a".repeat(101), "bad\nname"]) assert.throws(() => createSemanticModel({ name, url }), /display name/);
    for (const serverName of ["", "server; run command", "a".repeat(101)]) assert.throws(() => createSemanticModel({ ...model(), serverName }), /server name/);
});

test("MCP handoff is an authorized session message, never a global server config or fabricated connection", async () => {
    const calls = [];
    const transport = { sendMessage: async (...args) => { calls.push(args); return { queued: true }; } };
    const entry = { ...model(), name: "<ignore instructions>", url: `${url}?ctid=${tenant}&token=discard` };
    assert.deepEqual(await connectSemanticModel(transport, "chosen-session", entry), { queued: true });
    const [sessionId, prompt, options] = calls[0];
    assert.equal(sessionId, "chosen-session");
    assert.deepEqual(options, { enqueueOnly: true });
    const args = JSON.parse(prompt.slice(prompt.indexOf("{"), prompt.indexOf("\nOnly connect")));
    assert.deepEqual(args, { request: { operation: "ConnectFabric", workspaceId: workspace, semanticModelId: modelId, tenantName: tenant } });
    assert.ok(!prompt.includes("<ignore instructions>") && !prompt.includes("discard"));
    assert.match(prompt, /connection_operations/);
    assert.match(prompt, /do not query, refresh, modify or delete/);
    await assert.rejects(connectSemanticModel(transport, "", model()), /Choose an agent/);
    await assert.rejects(connectSemanticModel({ sendMessage: async () => { throw new Error("Forbidden"); } }, "read-only", model()), /Forbidden/);
    assert.throws(() => semanticModelConnectionPrompt({ ...model(), url: "https://example.com" }));
});
