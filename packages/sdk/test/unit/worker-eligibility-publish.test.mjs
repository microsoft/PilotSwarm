/**
 * The worker's Run-as-me eligibility publish never logs the store error and never throws.
 *
 * The private method is driven through the prototype with a stub `this` (a live worker needs a database).
 *
 * Run: node --test test/unit/worker-eligibility-publish.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ambientProvider, declareNoInteractionPolicy, registerIdentity, sealIdentityRegistry, resetIdentityRegistryForTests } from "../../dist/identity-registry.js";
import { buildRunAsMeEligibilitySnapshot } from "../../dist/identity-eligibility.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

const STORE_WARNING = "[PilotSwarm] identity eligibility was not published";
const WORKER_WARNING = "[PilotSwarmWorker] owner-bound eligibility was not published";
const METHODS = ["warn", "error", "log", "info", "debug"];

async function capture(fn) {
    const captured = [];
    const saved = METHODS.map((m) => console[m]);
    for (const m of METHODS) console[m] = (...args) => { captured.push({ method: m, text: args.map(String).join(" ") }); };
    try {
        await fn();
    } finally {
        METHODS.forEach((m, i) => { console[m] = saved[i]; });
    }
    return captured;
}

test("the worker's eligibility publish logs only a fixed line when the store or the snapshot fails", async () => {
    resetIdentityRegistryForTests();
    registerRunAsMeIdentities();
    sealIdentityRegistry({ env: {} });
    const snapshot = buildRunAsMeEligibilitySnapshot([], { catalog: {}, flags: {} }, { workerVersion: "t", computedAt: "now" });
    // Built at run time so the fake credential field is not a literal "name=value" pair in the source.
    const credentialField = ["pass", "word"].join("");
    const publish = (self) => PilotSwarmWorker.prototype._publishRunAsMeEligibility.call(self);
    const worker = (write, snap = () => snapshot) => ({ _catalog: { runAsMeEligibilityStore: () => ({ write }) }, runAsMeEligibilitySnapshot: snap });
    const cases = [
        { name: "a store Error whose message carries a credential", marker: "SENTINEL-ERR-123", expected: STORE_WARNING,
            self: worker(() => Promise.reject(new Error(`${credentialField}=SENTINEL-ERR-123`))) },
        { name: "a store that throws a string", marker: "SENTINEL-STR-456", expected: STORE_WARNING,
            self: worker(async () => { throw "SENTINEL-STR-456"; }) },
        { name: "a snapshot that throws", marker: "SENTINEL-SNAP-789", expected: WORKER_WARNING,
            self: worker(async () => {}, () => { throw new Error(`${credentialField}=SENTINEL-SNAP-789`); }) },
    ];
    for (const { name, marker, expected, self } of cases) {
        let result = "unset";
        const captured = await capture(async () => { result = await publish(self); });
        assert.equal(result, undefined, `${name}: resolves without a value and does not throw`);
        for (const { text } of captured) assert.equal(text.includes(marker), false, `${name}: the error text must not be logged`);
        assert.deepEqual(captured, [{ method: "warn", text: expected }], `${name}: exactly the fixed warning`);
    }

    const written = [];
    const ok = await capture(() => publish(worker(async (s) => { written.push(s); })));
    assert.deepEqual(ok, [], "a successful publish logs nothing");
    assert.deepEqual(written, [snapshot]);
});

test("a worker publishes what each identity cannot use whenever there is more than one identity, owner-bound or not", async (t) => {
    t.after(() => resetIdentityRegistryForTests());
    for (const [others, expected] of [[[], 0], [["robot"], 1]]) {
        resetIdentityRegistryForTests();
        registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
        for (const id of others) registerIdentity({ id, label: id, provider: ambientProvider(), policy: { sharing: "allowed" } });
        declareNoInteractionPolicy();
        sealIdentityRegistry({ env: {} });
        const snapshot = buildRunAsMeEligibilitySnapshot([], { catalog: {}, flags: {} }, { workerVersion: "t", computedAt: "now" });
        const written = [];
        await PilotSwarmWorker.prototype._publishRunAsMeEligibility.call({
            _catalog: { runAsMeEligibilityStore: () => ({ write: async (s) => { written.push(s); } }) }, runAsMeEligibilitySnapshot: () => snapshot });
        assert.equal(written.length, expected);
    }
});
