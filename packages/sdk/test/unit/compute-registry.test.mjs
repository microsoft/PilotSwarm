/**
 * Compute target, provider and registry unit tests: validates neutral target parsing, provider registration,
 * multi-provider routing by kind, fail-closed startup checks, session release and disposal, and the placement a new session inherits.
 *
 * Run: node --test test/unit/compute-registry.test.mjs   (requires a prior build)
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
    ComputeRegistry,
    ComputeTargetError,
    createComputeRegistry,
    inheritedPlacementOptions,
    parseComputeTarget,
} from "../../dist/compute-target.js";

function sampleTarget(overrides = {}) {
    return {
        id: "target-alpha-1",
        kind: "provider-alpha",
        statePolicy: "store-owned",
        displayName: "Alpha Remote Pool",
        enabled: true,
        config: { region: "east" },
        ...overrides,
    };
}

function sampleProvider(overrides = {}) {
    return {
        kind: "provider-alpha",
        supportedStatePolicies: ["store-owned"],
        ...overrides,
    };
}

test("parseComputeTarget: freezes the target and keeps only its own policy's settings block, as plain JSON it does not read", () => {
    const parsed = parseComputeTarget(sampleTarget());
    assert.deepEqual(Object.keys(parsed).sort(), ["config", "displayName", "enabled", "id", "kind", "statePolicy"]);
    assert.equal(parsed.id, "target-alpha-1");
    assert.equal(parsed.statePolicy, "store-owned");
    assert.equal(Object.isFrozen(parsed), true);
    assert.equal(Object.isFrozen(parsed.config), true);
    assert.equal(parseComputeTarget(sampleTarget({ displayName: undefined })).displayName, null);

    // The settings block is the policy module's to validate; this one only checks it is plain JSON and freezes it.
    const withSettings = parseComputeTarget(sampleTarget({ storeOwned: { maxArchiveBytes: 4096, anything: { nested: [1] } } }));
    assert.deepEqual(withSettings.storeOwned, { maxArchiveBytes: 4096, anything: { nested: [1] } });
    assert.equal(Object.isFrozen(withSettings.storeOwned.anything), true);

    assert.throws(() => parseComputeTarget(sampleTarget({ storeOwned: [1] })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ storeOwned: { at: () => 1 } })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ displayName: 7 })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ statePolicy: "unsupported" })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ kind: "UPPER_BAD" })), ComputeTargetError);
});

test("parseComputeTarget: refuses a top-level key that is not a target field, such as a misspelt settings block", () => {
    for (const extra of [{ name: "alpha" }, { class: "shared" }, { storeOwnd: {} }, { Config: {} }, { targetId: "target-alpha-1" }]) {
        const key = Object.keys(extra)[0];
        assert.throws(() => parseComputeTarget(sampleTarget(extra)), (err) => err instanceof ComputeTargetError && err.message.includes(`"${key}"`), key);
        assert.throws(() => new ComputeRegistry({ targets: [sampleTarget(extra)] }), ComputeTargetError, key);
    }
    const all = parseComputeTarget(sampleTarget({ storeOwned: { maxArchiveBytes: 1 } }));
    assert.deepEqual(Object.keys(all).sort(), ["config", "displayName", "enabled", "id", "kind", "statePolicy", "storeOwned"]);
});

test("ComputeRegistry: routes multiple target kinds to their matching providers and ignores disabled targets", () => {
    const alpha = sampleProvider({ kind: "provider-alpha" });
    const beta = sampleProvider({ kind: "provider-beta" });
    const registry = createComputeRegistry({
        targets: [
            sampleTarget({ id: "t-a", kind: "provider-alpha" }),
            sampleTarget({ id: "t-b", kind: "provider-beta" }),
            sampleTarget({ id: "t-disabled", kind: "provider-missing", enabled: false }),
        ],
        providers: [alpha],
    });
    registry.registerProvider(beta);

    assert.deepEqual(registry.targetIds(), ["t-a", "t-b", "t-disabled"]);
    assert.deepEqual(registry.providerKinds(), ["provider-alpha", "provider-beta"]);

    const resolvedA = registry.resolveTarget("t-a");
    assert.equal(resolvedA?.provider, alpha);
    assert.equal(resolvedA?.target.id, "t-a");

    const resolvedB = registry.resolveTarget("t-b");
    assert.equal(resolvedB?.provider, beta);

    assert.equal(registry.resolveTarget("t-disabled"), undefined);
    assert.equal(registry.resolveTarget("t-unknown"), undefined);

    const verified = [];
    registry.validateForStart((r) => verified.push(`${r.target.id}:${r.provider.kind}`));
    assert.deepEqual(verified, ["t-a:provider-alpha", "t-b:provider-beta"]);
});

test("ComputeRegistry: fails closed on duplicate ids/kinds and missing provider at start", () => {
    assert.throws(
        () => new ComputeRegistry({ targets: [sampleTarget({ id: "dup" }), sampleTarget({ id: "dup" })] }),
        ComputeTargetError,
    );
    const registry = new ComputeRegistry({ targets: [sampleTarget({ id: "t1", kind: "provider-alpha" })] });
    assert.throws(() => registry.validateForStart(), /unregistered provider kind provider-alpha/);

    registry.registerProvider(sampleProvider({ kind: "provider-alpha" }));
    assert.throws(() => registry.registerProvider(sampleProvider({ kind: "provider-alpha" })), ComputeTargetError);
});

test("ComputeRegistry: releaseSession reaches only the provider of the request's target", async () => {
    const seen = [];
    const alpha = sampleProvider({
        kind: "provider-alpha",
        async releaseSession(req) { seen.push(`alpha:${req.sessionId}:${req.reason}`); },
    });
    const beta = sampleProvider({
        kind: "provider-beta",
        async releaseSession(req) { seen.push(`beta:${req.sessionId}:${req.reason}`); throw new Error("advisory failure"); },
    });
    const registry = createComputeRegistry({
        targets: [
            sampleTarget({ id: "t-a", kind: "provider-alpha" }),
            sampleTarget({ id: "t-b", kind: "provider-beta" }),
        ],
        providers: [alpha, beta],
    });

    await registry.releaseSession({ sessionId: "s1", targetId: "t-a", reason: "deleted" });
    assert.deepEqual(seen, ["alpha:s1:deleted"]);

    // A failing provider is logged, never thrown.
    await registry.releaseSession({ sessionId: "s2", targetId: "t-b", reason: "deleted" });
    assert.deepEqual(seen, ["alpha:s1:deleted", "beta:s2:deleted"]);

    // A target the registry does not hold, or none, reaches no provider.
    await registry.releaseSession({ sessionId: "s3", targetId: "t-unknown", reason: "deleted" });
    await registry.releaseSession({ sessionId: "s4", reason: "deleted" });
    assert.deepEqual(seen, ["alpha:s1:deleted", "beta:s2:deleted"]);
});

test("ComputeRegistry: disposeAll calls every provider even when one throws and surfaces the failure", async () => {
    const disposed = [];
    const registry = createComputeRegistry({
        providers: [
            sampleProvider({ kind: "provider-a", async dispose() { disposed.push("a"); throw new Error("boom-a"); } }),
            sampleProvider({ kind: "provider-b", async dispose() { disposed.push("b"); } }),
        ],
    });

    await assert.rejects(() => registry.disposeAll(), /boom-a/);
    assert.deepEqual(disposed, ["a", "b"]);
});

test("parseComputeTarget: deep-freezes nested config and refuses non-JSON values or cycles", () => {
    const nested = { nested: { list: [1, { deep: "ok" }] } };
    const parsed = parseComputeTarget(sampleTarget({ config: nested }));
    assert.equal(Object.isFrozen(parsed.config), true);
    assert.equal(Object.isFrozen(parsed.config.nested), true);
    assert.equal(Object.isFrozen(parsed.config.nested.list), true);
    assert.equal(Object.isFrozen(parsed.config.nested.list[1]), true);
    nested.nested.list[1].deep = "mutated";
    assert.equal(parsed.config.nested.list[1].deep, "ok");

    assert.throws(() => parseComputeTarget(sampleTarget({ config: { fn: () => {} } })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ config: { undef: undefined } })), ComputeTargetError);
    assert.throws(() => parseComputeTarget(sampleTarget({ config: { n: Number.NaN } })), ComputeTargetError);
    const cycle = {};
    cycle.self = cycle;
    assert.throws(() => parseComputeTarget(sampleTarget({ config: cycle })), ComputeTargetError);
});

test("parseComputeTarget: arrays are dense own data, read by index without calling any of their methods", () => {
    assert.throws(() => parseComputeTarget(sampleTarget({ config: { list: [1, , 3] } })), /dense lists/);
    assert.throws(() => parseComputeTarget(sampleTarget({ config: { list: new Array(2) } })), /dense lists/);
    const accessor = [1];
    Object.defineProperty(accessor, 0, { get() { return 1; }, enumerable: true });
    assert.throws(() => parseComputeTarget(sampleTarget({ config: { list: accessor } })), /dense lists/);

    const hostile = [1, { deep: [2] }];
    hostile.map = () => { throw new Error("the input's map was called"); };
    hostile[Symbol.iterator] = () => { throw new Error("the input's iterator was called"); };
    const parsed = parseComputeTarget(sampleTarget({ storeOwned: { list: hostile } }));
    assert.deepEqual(parsed.storeOwned.list, [1, { deep: [2] }]);
    assert.equal(Object.getPrototypeOf(parsed.storeOwned.list), Array.prototype);
    assert.equal(Object.isFrozen(parsed.storeOwned.list), true);
    assert.equal(Object.hasOwn(parsed.storeOwned.list, "map"), false, "a fresh array, not a copy of the input's own properties");
});

test("ComputeRegistry: supportedStatePolicies must be a dense array, read without calling its methods", () => {
    const refused = /supportedStatePolicies entry, as a dense array/;
    assert.throws(() => new ComputeRegistry({ providers: [sampleProvider({ supportedStatePolicies: ["store-owned", , "store-owned"] })] }), refused);
    assert.throws(() => new ComputeRegistry({ providers: [sampleProvider({ supportedStatePolicies: { 0: "store-owned", length: 1 } })] }), refused);
    assert.throws(() => new ComputeRegistry({ providers: [sampleProvider({ supportedStatePolicies: "store-owned" })] }), refused);
    assert.throws(() => new ComputeRegistry({ providers: [sampleProvider({ supportedStatePolicies: [] })] }), refused);

    const policies = ["store-owned"];
    policies.every = () => true;
    policies[Symbol.iterator] = () => { throw new Error("the input's iterator was called"); };
    const registry = new ComputeRegistry({ targets: [sampleTarget({ id: "t1" })], providers: [sampleProvider({ supportedStatePolicies: policies })] });
    assert.equal(registry.resolveTarget("t1")?.target.id, "t1");
    const overridden = ["unsupported"];
    overridden.every = () => true;
    assert.throws(() => new ComputeRegistry({ providers: [sampleProvider({ supportedStatePolicies: overridden })] }), refused);
});

test("ComputeRegistry: snapshots provider metadata and refuses mutations once sealed", () => {
    const policies = ["store-owned"];
    const mutableProvider = sampleProvider({ kind: "provider-alpha", supportedStatePolicies: policies });
    const registry = createComputeRegistry({
        targets: [sampleTarget({ id: "t1", kind: "provider-alpha" })],
        providers: [mutableProvider],
    });
    policies.length = 0;
    assert.equal(registry.resolveTarget("t1")?.provider, mutableProvider, "mutating caller array does not alter snapshotted policies");

    registry.seal();
    assert.equal(registry.isSealed(), true);
    assert.throws(() => registry.registerProvider(sampleProvider({ kind: "provider-beta" })), /sealed/);
    assert.throws(() => registry.addTarget(sampleTarget({ id: "t2" })), /sealed/);
});

test("inheritedPlacementOptions: a compute target is passed on alone; folders pass only without one; a workspace with a target is refused", () => {
    const folders = { workspace: { root: "git", folder: "repo" }, workspaceDefaults: null, workingDirectory: "/work" };
    assert.deepEqual(inheritedPlacementOptions(folders), folders);
    assert.deepEqual(inheritedPlacementOptions({}), {});
    assert.deepEqual(
        inheritedPlacementOptions({ computeTarget: { targetId: "target-alpha-1" }, workspaceDefaults: null, workingDirectory: "/work" }),
        { computeTarget: { targetId: "target-alpha-1" } },
    );
    assert.throws(
        () => inheritedPlacementOptions({ computeTarget: { targetId: "target-alpha-1" }, workspace: { root: "git", folder: "repo" } }),
        ComputeTargetError,
    );
});
