import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { allowedWorkflowTool, compareWorkflowTool, resolveWorkflowTool, workflowToolGrant } from "../../dist/workflow/tool-policy.js";
import { toolChangeNotice } from "../../dist/workflow/tool-changes.js";
import { isFifoItemTooLarge } from "../../dist/orchestration/queue.js";
import { MAX_FIFO_ITEM_BYTES } from "../../dist/orchestration/state.js";

test("hash-only grants retain the seven measured, one-way native documentation aliases", () => {
    const { changed } = JSON.parse(readFileSync(new URL("../fixtures/copilot-native-tool-schema/1.0.83-to-1.0.112.json", import.meta.url)));
    for (const { name, oldHash, newHash, new: schema } of changed) {
        const legacy = { name, schemaHash: oldHash };
        const metadata = { name, input_schema: schema };
        const current = workflowToolGrant(metadata);
        assert.equal(compareWorkflowTool(legacy, current).kind, "description", name);
        if (allowedWorkflowTool(metadata)) assert.equal(resolveWorkflowTool(name, [legacy], [metadata]), metadata);
        else assert.throws(() => resolveWorkflowTool(name, [legacy], [metadata]), /not permitted/);
        assert.equal(compareWorkflowTool({ name, schemaHash: newHash }, legacy).kind, "unknown");
        assert.equal(compareWorkflowTool({ ...legacy, mcpServerName: "external" }, current).kind, "unknown");
    }
});

const tool = schema => ({ name: "deliver", input_schema: schema });
const before = { type: "object", properties: { address: { type: "string", enum: ["east", "west"], description: "Old" },
    description: { type: "string" } }, required: ["address"], additionalProperties: false };
const resolve = (after, original = before) => resolveWorkflowTool("deliver", [workflowToolGrant(tool(original))], [tool(after)]);

test("the grant owns a normalized copy and accepts documentation edits and additive contracts", () => {
    const grant = workflowToolGrant(tool(before));
    const after = structuredClone(before);
    Object.assign(after.properties.address, { description: "New", title: "Title", examples: ["a"], $comment: "note" });
    assert.deepEqual(resolve(after), tool(after));
    assert.notEqual(grant.schemaHash, workflowToolGrant(tool(after)).schemaHash);
    assert.equal(grant.contractHash, workflowToolGrant(tool(after)).contractHash);
    assert.deepEqual(grant.schema.properties.description, { type: "string" });
    assert.equal(Object.hasOwn(grant.schema.properties.address, "description"), false);
    after.properties.address.enum.push("north");
    after.properties.note = { type: "number" };
    assert.deepEqual(resolve(after), tool(after));
    assert.notEqual(grant.contractHash, workflowToolGrant(tool(after)).contractHash);
});

test("incompatible contracts give the host a typed change and both normalized schemas", () => {
    for (const edit of [
        schema => delete schema.properties.description,
        schema => schema.required.push("description"),
        schema => schema.properties.address.type = "number",
        schema => schema.properties.address.enum.pop(),
        schema => schema.properties.address.maxLength = 3,
        schema => schema.properties.address.default = { title: "west" },
    ]) {
        const after = structuredClone(before);
        edit(after);
        assert.throws(() => resolve(after), error => {
            assert.equal(error.code, "WORKFLOW_TOOL_CHANGED");
            assert.equal(error.changes[0].tool, "deliver");
            assert.deepEqual(error.changes[0].admitted, workflowToolGrant(tool(before)).schema);
            assert.deepEqual(error.changes[0].current, workflowToolGrant(tool(after)).schema);
            return true;
        });
    }
});

test("normalization preserves data, negative schemas and exclusive alternatives", () => {
    for (const key of ["default", "const", "enum"]) {
        const literal = label => ({ [key]: key === "enum" ? [{ title: label }] : { title: label } });
        assert.throws(() => resolve(literal("after"), literal("before")), { code: "WORKFLOW_TOOL_CHANGED" });
    }
    for (const key of ["oneOf", "not"]) {
        const make = values => ({ [key]: key === "oneOf" ? [{ enum: values }, { const: "a" }] : { enum: values } });
        assert.throws(() => resolve(make(["a", "b"]), make(["b"])), { code: "WORKFLOW_TOOL_CHANGED" });
    }
    const nested = value => ({ anyOf: [{ items: { type: "number", title: value } }] });
    assert.deepEqual(resolve(nested("a"), nested("b")), tool(nested("a")));
    const alternatives = values => ({ allOf: [{ anyOf: [{ items: { enum: values } }] }] });
    assert.deepEqual(resolve(alternatives([1, 2]), alternatives([1])), tool(alternatives([1, 2])));
    assert.throws(() => resolve(alternatives([1]), alternatives([1, 2])), { code: "WORKFLOW_TOOL_CHANGED" });
});

test("a hash-only Start reports unknown details on mismatch; no grant is not drift", () => {
    const { name, schemaHash } = workflowToolGrant(tool(before));
    const legacy = { name, schemaHash };
    assert.deepEqual(resolveWorkflowTool(name, [legacy], [tool(before)]), tool(before));
    for (const [offered, kind] of [[[tool({ ...before, title: "New" })], "unknown"], [[], "removed"]]) {
        assert.throws(() => resolveWorkflowTool(name, [legacy], offered), error =>
            error.code === "WORKFLOW_TOOL_CHANGED" && error.changes[0].kind === kind && error.changes[0].admitted === null);
    }
    assert.throws(() => resolveWorkflowTool(name, [], [tool(before)]), /not uniquely admitted/);
});

test("only an active pause explains how the owner can approve that specific retry", () => {
    const pauseId = `nx-${"a".repeat(40)}`;
    const notice = (readmitted, text) => toolChangeNotice("job", "run", pauseId,
        { stateId: "deliver", changes: [{ current: { const: text } }] }, readmitted).prompt.split("\n")[1];
    for (const value of ["new", "界".repeat(30_000)]) {
        const active = notice(false, value);
        assert.ok(active.includes(`approve readmit ${pauseId}`));
        assert.match(active, /portal/i);
        assert.doesNotMatch(notice(true, value), /approve readmit/);
    }
});

test("the notice fits the serialized queue item exactly or names the original visit", () => {
    const make = label => toolChangeNotice("job", "run", "visit", { stateId: "send", changes: [{ current: { const: label } }] });
    const item = ({ prompt, sender, clientMessageId }) => ({ kind: "prompt", prompt, sender, clientMessageIds: [clientMessageId], bootstrap: false });
    const base = 'é"<>\\';
    const remaining = MAX_FIFO_ITEM_BYTES - Buffer.byteLength(JSON.stringify([item(make(base))]));
    const exact = make(base + "x".repeat(remaining));
    assert.equal(Buffer.byteLength(JSON.stringify([item(exact)])), MAX_FIFO_ITEM_BYTES);
    assert.equal(isFifoItemTooLarge(item(exact)), false);
    for (const suffix of ["x", "界".repeat(30_000)]) {
        const over = make(base + "x".repeat(remaining) + suffix);
        assert.equal(isFifoItemTooLarge(item(over)), false);
        assert.equal(over.clientMessageId, exact.clientMessageId);
        assert.match(over.prompt, /type=tools_changed.*state=send/);
        assert.match(over.prompt, /side effects.*read_workflow/);
        assert.deepEqual(JSON.parse(over.prompt.split("\n").at(-1)).read, { workflow_id: "job", run_id: "run", execution_id: "visit" });
    }
});
