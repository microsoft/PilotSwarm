import test from "node:test";
import assert from "node:assert/strict";
import { connectSemanticModel, createSemanticModel, parsePowerBiModelLink, parseSemanticModelInput, saveSemanticModel, semanticModelConnectionPrompt, semanticModelPreset, modelFromPreset, discoverSemanticModels } from "../src/semantic-models/powerbi.js";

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

test("manual IDs and names configure arbitrary accessible models, without requiring a copied URL", () => {
    const ids = { name: "Other model", mode: "ids", workspaceId: workspace, semanticModelId: modelId, tenantName: tenant };
    assert.deepEqual(parseSemanticModelInput(ids).request, parsePowerBiModelLink(`${url}?ctid=${tenant}`).request);
    const named = { name: "Named model", mode: "names", workspaceName: "Finance & Planning", semanticModelName: "FY27 forecast", tenantName: tenant };
    assert.deepEqual(parseSemanticModelInput(named).request, { operation: "ConnectFabric", workspaceName: named.workspaceName,
        semanticModelName: named.semanticModelName, tenantName: tenant });
    for (const entry of [model(), ids, named]) {
        const preset = semanticModelPreset(entry);
        assert.deepEqual(modelFromPreset(preset), createSemanticModel(entry));
        assert.equal(preset.enabledByDefault, true);
        assert.deepEqual(preset.arguments, { request: parseSemanticModelInput(entry).request });
    }
    assert.equal(semanticModelPreset({ ...named, enabledByDefault: false }).enabledByDefault, false);
    assert.throws(() => parseSemanticModelInput({ ...ids, workspaceId: "not-an-id" }), /GUID/);
    assert.throws(() => parseSemanticModelInput({ ...named, workspaceName: "\n" }), /exact workspace/);
    assert.throws(() => parseSemanticModelInput({ ...named, tenantName: "bad" }), /tenant GUID/);
    assert.throws(() => modelFromPreset({ ...semanticModelPreset(named), id: "different" }), /inconsistent/);
    const mismatched = semanticModelPreset(named);
    mismatched.arguments.request.semanticModelName = "Different model";
    assert.throws(() => modelFromPreset(mismatched), /inconsistent/, "UI must show exactly the model configured for the agent");
    const reordered = semanticModelPreset(named);
    reordered.arguments.request = Object.fromEntries(Object.entries(reordered.arguments.request).reverse());
    assert.deepEqual(modelFromPreset(reordered), createSemanticModel(named));
});

test("model discovery lists the selected workspace via an explicit MCP connection without modifying models", async () => {
    const calls = [];
    await discoverSemanticModels({ sendMessage: async (...args) => { calls.push(args); } }, "chosen", {
        serverName: "powerbi-modeling-mcp", workspaceName: 'Sales; Password="injected"', tenantName: tenant,
    });
    const [session, prompt, options] = calls[0];
    assert.equal(session, "chosen");
    assert.deepEqual(options, { enqueueOnly: true });
    const json = prompt.split("\n")[2];
    const request = JSON.parse(json).request;
    assert.equal(request.operation, "Connect");
    assert.ok(request.connectionString.includes("Sales%3B%20Password%3D%22injected%22"));
    assert.equal(request.connectionString.split(";").length, 2, "workspace cannot inject connection-string parameters");
    assert.match(prompt, /database_operations/);
    assert.match(prompt, /explicit connectionName/);
    assert.match(prompt, /Enumerate only/);
    await assert.rejects(discoverSemanticModels({}, "", {}), /Choose an agent/);
});
