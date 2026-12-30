/**
 * ToolsSandbox Unit 1: contract validation, selection/default resolution,
 * canonical RFC 8785 input hashing, typed error validation, handle/ref
 * assertions, provider registry, worker registration, and Null direct
 * execution equivalence tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as sdk from "../../dist/index.js";
import {
    DEFAULT_TOOLS_SANDBOX_SELECTION,
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    NullToolsSandbox,
    NullToolsSandboxProvider,
    PilotSwarmWorker,
    TOOLS_SANDBOX_COMPUTE_STATES,
    TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    assertCallRefMatchesHandle,
    canonicalizeJsonRfc8785,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    loadExtensionModules,
    requireStoredToolsSandboxSelection,
    resolveToolsSandboxSelection,
    validateManagedCallEnvelope,
    validateToolsSandboxAcquired,
    validateToolsSandboxProfile,
    validateToolsSandboxSelection,
    validateWorkspaceSandboxCapabilities,
} from "../../dist/index.js";
import { SystemToolsSandbox } from "../../dist/null-tools-sandbox.js";

function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function makeFakeManagedProvider(id, profiles = [], acquireImpl = null, supportedTools = null) {
    const allowedSet = supportedTools ? new Set(supportedTools) : null;
    return {
        id,
        async listProfiles() { return profiles; },
        async acquire(request) {
            const validated = sdk.validateToolsSandboxCatalog(request?.catalog);
            if (allowedSet && validated.tools !== undefined) {
                const unsupported = validated.tools
                    .map((t) => t.name)
                    .filter((name) => !allowedSet.has(name));
                if (unsupported.length > 0) {
                    throw new ToolsSandboxProviderError({
                        code: "CATALOG_MISMATCH",
                        retryable: false,
                        message: `Requested catalog contains unsupported tool(s): ${unsupported.join(", ")}`,
                    });
                }
            }
            if (acquireImpl) return acquireImpl({ ...request, catalog: validated });
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: "not wired",
            });
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeSampleProfile(profileId = "p17", overrides = {}) {
    return {
        profileId,
        revision: "r3",
        label: "Runtime 24",
        accessSummary: "Live folders",
        modes: ["dedicated", "shared"],
        available: true,
        programs: ["runtime", "git"],
        supportsBackground: true,
        ...overrides,
    };
}

function makeSampleAcquireRequest(overrides = {}) {
    return {
        binding: {
            sandboxId: "box-42",
            allocationId: "a7",
            providerId: "proc-test",
            profileId: "p17",
            profileRevision: "r3",
            ownerId: "dev:ana",
            lifetime: "dedicated",
        },
        member: {
            sessionId: "sess-1",
            lifetimeId: "life-1",
            role: "agent",
            leaseEpoch: 1,
        },
        workspace: {
            workspaceRef: "w42",
            revision: "rev-1",
            folders: [
                { name: "work", sourceRef: "folder-51", checkoutRef: "cart-9", readOnly: false, required: true },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        },
        catalog: { ref: "cat-v1", digest: "digest-abc" },
        signal: new AbortController().signal,
        ...overrides,
    };
}

function makeDummyManagedSandbox() {
    return {
        invoke: async () => { throw new Error("unused"); },
        lookup: async () => ({ status: "notStarted" }),
        cancel: async () => {},
        readOutput: async () => new Uint8Array(),
    };
}

// ── Selection shape validation (B2 neutral hostile keys, m1, m2, m3, m6) ───

test("validateToolsSandboxSelection accepts the three exact selection shapes and returns frozen copies", () => {
    const nullSel = validateToolsSandboxSelection({ kind: "null" });
    assert.deepEqual(nullSel, { kind: "null" });
    assert.equal(Object.isFrozen(nullSel), true);

    const dedSel = validateToolsSandboxSelection({ kind: "dedicated", profileId: "p17" });
    assert.deepEqual(dedSel, { kind: "dedicated", profileId: "p17" });
    assert.equal(Object.isFrozen(dedSel), true);

    const sharedSel = validateToolsSandboxSelection({ kind: "shared", sandboxId: "box-42" });
    assert.deepEqual(sharedSel, { kind: "shared", sandboxId: "box-42" });
    assert.equal(Object.isFrozen(sharedSel), true);
    assert.deepEqual(DEFAULT_TOOLS_SANDBOX_SELECTION, { kind: "null" });
});

test("validateToolsSandboxSelection rejects hostile keys, unknown kinds, prototype tricks, symbols, getters, and unsafe identifiers", () => {
    const withSymbol = { kind: "null", [Symbol("extra")]: 1 };
    const withNonEnum = { kind: "null" };
    Object.defineProperty(withNonEnum, "hidden", { value: true, enumerable: false });

    const invalidInputs = [
        null,
        undefined,
        "null",
        42,
        [],
        {},
        withSymbol,
        withNonEnum,
        { kind: "system" },
        { kind: "process" },
        { kind: "remote", profileId: "p17" },
        { kind: "null", backendOptions: {} },
        { kind: "null", hostSetting: "h-1" },
        { kind: "null", placement: "zone-a" },
        { kind: "dedicated" },
        { kind: "dedicated", profileId: "" },
        { kind: "dedicated", profileId: "   " },
        { kind: "dedicated", profileId: " p17 " },
        { kind: "dedicated", profileId: "p 17" },
        { kind: "dedicated", profileId: "../../etc/passwd" },
        { kind: "dedicated", profileId: "box\u202e24" },
        { kind: "dedicated", profileId: "box\u200b42" },
        { kind: "dedicated", profileId: "box\u0085x" },
        { kind: "dedicated", profileId: "box\u2028x" },
        { kind: "dedicated", profileId: "box\uD800" },
        { kind: "dedicated", profileId: 123 },
        { kind: "dedicated", profileId: "p17", hostSetting: "r24" },
        { kind: "dedicated", profileId: "p17", placement: "west" },
        { kind: "dedicated", profileId: "p17", secretToken: "redacted" },
        { kind: "dedicated", profileId: "p17", backendOptions: { cpu: 2 } },
        { kind: "dedicated", sandboxId: "box-42" },
        { kind: "shared" },
        { kind: "shared", sandboxId: "" },
        { kind: "shared", sandboxId: "   " },
        { kind: "shared", profileId: "p17" },
        { kind: "shared", sandboxId: "box-42", profileId: "p17" },
        { kind: "shared", sandboxId: "box-42", extra: true },
    ];
    for (const bad of invalidInputs) {
        assert.throws(
            () => validateToolsSandboxSelection(bad),
            (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT" && err.retryable === false,
            `expected INVALID_INPUT`,
        );
    }

    // m1: prototype chain pollution must not supply kind.
    const origProtoKind = Object.getOwnPropertyDescriptor(Object.prototype, "kind");
    try {
        Object.defineProperty(Object.prototype, "kind", { value: "null", configurable: true, writable: true });
        assert.throws(
            () => validateToolsSandboxSelection({ backendOptions: { cpu: 2 } }),
            (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
        );
    } finally {
        if (origProtoKind) Object.defineProperty(Object.prototype, "kind", origProtoKind);
        else delete Object.prototype.kind;
    }

    // m2: getter TOCTOU must read profileId / sandboxId exactly once.
    let reads = 0;
    const toctou = {
        kind: "dedicated",
        get profileId() {
            reads += 1;
            return reads === 1 ? "p17" : { evil: true };
        },
    };
    const validated = validateToolsSandboxSelection(toctou);
    assert.deepEqual(validated, { kind: "dedicated", profileId: "p17" });
    assert.equal(reads, 1);
});

// ── Default resolution ──────────────────────────────────────────────────────

test("resolveToolsSandboxSelection applies explicit > userDefault > deploymentDefault > null", () => {
    assert.deepEqual(resolveToolsSandboxSelection({}), { kind: "null" });
    assert.deepEqual(
        resolveToolsSandboxSelection({
            deploymentDefault: { kind: "dedicated", profileId: "p-deploy" },
        }),
        { kind: "dedicated", profileId: "p-deploy" },
    );
    assert.deepEqual(
        resolveToolsSandboxSelection({
            deploymentDefault: { kind: "dedicated", profileId: "p-deploy" },
            userDefault: { kind: "shared", sandboxId: "box-42" },
        }),
        { kind: "shared", sandboxId: "box-42" },
    );
    assert.deepEqual(
        resolveToolsSandboxSelection({
            deploymentDefault: { kind: "dedicated", profileId: "p-deploy" },
            userDefault: { kind: "shared", sandboxId: "box-42" },
            explicit: { kind: "null" },
        }),
        { kind: "null" },
    );
});

test("resolveToolsSandboxSelection rejects shared deployment defaults and never falls back on invalid explicit input", () => {
    assert.throws(
        () => resolveToolsSandboxSelection({
            deploymentDefault: { kind: "shared", sandboxId: "box-42" },
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => resolveToolsSandboxSelection({
            explicit: null,
            deploymentDefault: { kind: "null" },
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => resolveToolsSandboxSelection({
            explicit: { kind: "dedicated", profileId: "p17", backendOptions: {} },
            userDefault: { kind: "null" },
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

// ── M7: requireStoredToolsSandboxSelection ──────────────────────────────────

test("requireStoredToolsSandboxSelection fails closed with SANDBOX_BINDING_MISSING and old name is removed", () => {
    assert.equal("requireStoredToolsSandboxBinding" in sdk, false);
    assert.deepEqual(requireStoredToolsSandboxSelection({ kind: "null" }), { kind: "null" });
    assert.deepEqual(
        requireStoredToolsSandboxSelection({ kind: "dedicated", profileId: "p17" }),
        { kind: "dedicated", profileId: "p17" },
    );
    for (const missingOrCorrupt of [null, undefined, {}, { kind: "unknown" }, "corrupt", { kind: "dedicated" }]) {
        assert.throws(
            () => requireStoredToolsSandboxSelection(missingOrCorrupt),
            (err) => isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING" && err.retryable === false,
        );
    }
});

// ── RFC 8785 canonical JSON & inputHash (m4) ────────────────────────────────

test("computeToolsSandboxInputHash produces RFC 8785 canonical SHA-256 hex independent of key order", () => {
    const h1 = computeToolsSandboxInputHash("bash", { b: 1, a: [true, null, -0, { z: "hi", y: 2 }] });
    const h2 = computeToolsSandboxInputHash("bash", { a: [true, null, 0, { y: 2, z: "hi" }], b: 1 });
    assert.equal(h1, h2);
    assert.match(h1, /^[0-9a-f]{64}$/);

    const expectedCanonical = '{"arguments":{"a":[true,null,0,{"y":2,"z":"hi"}],"b":1},"name":"bash"}';
    assert.equal(
        canonicalizeJsonRfc8785({ name: "bash", arguments: { b: 1, a: [true, null, -0, { z: "hi", y: 2 }] } }),
        expectedCanonical,
    );
    assert.equal(h1, sha256(expectedCanonical));
});

test("canonicalizeJsonRfc8785 rejects non-JSON, lone surrogates, symbol/extra keys, and excessive nesting with INVALID_INPUT", () => {
    const circular = {};
    circular.self = circular;

    const withSymKey = { a: 1, [Symbol("k")]: 2 };
    const withNonEnumKey = { a: 1 };
    Object.defineProperty(withNonEnumKey, "b", { value: 2, enumerable: false });
    const arrayWithExtra = [1, 2];
    arrayWithExtra.extra = "nope";
    const arrayWithSym = [1];
    arrayWithSym[Symbol("s")] = 2;

    let deep = "leaf";
    for (let i = 0; i < 250; i += 1) deep = [deep];

    const badValues = [
        undefined,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        12n,
        Symbol("x"),
        () => {},
        { a: undefined },
        [1, undefined],
        new Date(),
        new Map(),
        new Uint8Array([1, 2]),
        circular,
        "\uD800",
        "\uDFFF",
        { ["bad\uD800key"]: 1 },
        withSymKey,
        withNonEnumKey,
        arrayWithExtra,
        arrayWithSym,
        deep,
    ];
    for (const bad of badValues) {
        assert.throws(
            () => computeToolsSandboxInputHash("bash", bad),
            (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
            `expected INVALID_INPUT for non-canonical value`,
        );
    }
});

// ── M4, m11, m12: frozen arrays, typed provider/service errors, details ─────

test("error code arrays and retryable map are frozen and ToolsSandboxProviderError validates code and retryable", () => {
    assert.equal(Object.isFrozen(TOOLS_SANDBOX_COMPUTE_STATES), true);
    assert.equal(Object.isFrozen(TOOLS_SANDBOX_PROVIDER_ERROR_CODES), true);
    assert.equal(Object.isFrozen(TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE), true);
    assert.throws(() => TOOLS_SANDBOX_PROVIDER_ERROR_CODES.push("EXTRA"));
    assert.throws(() => TOOLS_SANDBOX_COMPUTE_STATES.push("EXTRA"));

    for (const code of TOOLS_SANDBOX_PROVIDER_ERROR_CODES) {
        const retryable = TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE[code];
        const err = new ToolsSandboxProviderError({ code, retryable, message: `test ${code}` });
        assert.equal(isToolsSandboxProviderError(err), true);
        assert.equal(err.code, code);
        assert.equal(err.retryable, retryable);
    }

    assert.throws(
        () => new ToolsSandboxProviderError({ code: "HOST_EVICTED", retryable: false, message: "bad" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: true, message: "bad retry" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: "bad retry" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    const branded = Object.assign(new Error("from another copy"), {
        code: "ALLOCATION_LOST",
        retryable: false,
        [Symbol.for("pilotswarm.toolsSandbox.providerError")]: true,
    });
    assert.equal(isToolsSandboxProviderError(branded), true);
    const spoofed = Object.assign(new Error("spoof"), {
        code: "NOT_A_CODE",
        retryable: false,
        [Symbol.for("pilotswarm.toolsSandbox.providerError")]: true,
    });
    assert.equal(isToolsSandboxProviderError(spoofed), false);

    const wsNotFound = new ToolsSandboxError({
        code: "WORKSPACE_NOT_FOUND",
        retryable: false,
        message: "workspace missing",
    });
    const wsForbidden = new ToolsSandboxError({
        code: "WORKSPACE_FORBIDDEN",
        retryable: false,
        message: "workspace forbidden",
    });
    const inUse = new ToolsSandboxError({
        code: "SANDBOX_IN_USE",
        retryable: false,
        message: "still bound",
        details: { boundCount: 2 },
    });
    assert.equal(isToolsSandboxError(wsNotFound), true);
    assert.equal(isToolsSandboxError(wsForbidden), true);
    assert.deepEqual(inUse.details, { boundCount: 2 });
    assert.equal(Object.isFrozen(inUse.details), true);
    assert.throws(
        () => new ToolsSandboxError({
            code: "SANDBOX_IN_USE",
            retryable: false,
            message: "bad details",
            details: { fn: () => {} },
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    // nm3: invalid ToolsSandboxError constructor args throw typed INVALID_INPUT (consistent with ToolsSandboxProviderError).
    assert.throws(
        () => new ToolsSandboxError({ code: "NOT_A_SERVICE_CODE", retryable: false, message: "bad" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT" && err.retryable === false,
    );
});

// ── B3 (core) & m5: validateManagedCallEnvelope & assertCallRefMatchesHandle ─

test("validateManagedCallEnvelope enforces turnId and leaseEpoch >= 1", () => {
    const makeCall = (overrides = {}) => {
        const name = "echo";
        const args = { x: 1 };
        const inputHash = computeToolsSandboxInputHash(name, args);
        return {
            callId: "call-1",
            name,
            arguments: args,
            executionClass: "read",
            ref: {
                callId: "call-1",
                turnId: "turn-1",
                sourceCallId: "src-1",
                inputHash,
                member: { sessionId: "sess-1", lifetimeId: "life-1", role: "agent", leaseEpoch: 1 },
                allocationId: "a7",
                startId: "s-1",
            },
            ...overrides,
        };
    };

    assert.doesNotThrow(() => validateManagedCallEnvelope(makeCall()));
    assert.doesNotThrow(() => validateManagedCallEnvelope(makeCall({
        ref: { ...makeCall().ref, turnId: null },
    })));

    const noTurnId = makeCall();
    delete noTurnId.ref.turnId;
    assert.throws(() => validateManagedCallEnvelope(noTurnId), (e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");
    assert.throws(
        () => validateManagedCallEnvelope(makeCall({ ref: { ...makeCall().ref, turnId: 42 } })),
        (e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT",
    );
    assert.throws(
        () => validateManagedCallEnvelope(makeCall({
            ref: { ...makeCall().ref, member: { sessionId: "sess-1", lifetimeId: "life-1", role: "agent", leaseEpoch: 0 } },
        })),
        (e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT",
    );
});

test("assertCallRefMatchesHandle enforces member, role, lifetime, epoch, allocation, and startId", () => {
    const req = makeSampleAcquireRequest();
    const handle = { startId: "start-1" };
    const memberV2 = { ...req.member, leaseEpoch: 2 };
    const baseRef = {
        callId: "call-1",
        turnId: "turn-1",
        sourceCallId: "src-1",
        inputHash: computeToolsSandboxInputHash("echo", { v: 1 }),
        member: { ...memberV2 },
        allocationId: req.binding.allocationId,
        startId: "start-1",
    };

    assert.doesNotThrow(() => assertCallRefMatchesHandle(baseRef, req.binding, memberV2, handle));

    for (const badRef of [
        { ...baseRef, member: { ...memberV2, sessionId: "sess-other" } },
        { ...baseRef, member: { ...memberV2, lifetimeId: "life-other" } },
        { ...baseRef, member: { ...memberV2, role: "control" } },
        { ...baseRef, allocationId: "alloc-other" },
        { ...baseRef, member: { ...memberV2, leaseEpoch: 1 } },
    ]) {
        assert.throws(
            () => assertCallRefMatchesHandle(badRef, req.binding, memberV2, handle, { mode: "invoke" }),
            (err) => isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH" && err.retryable === false,
        );
    }

    assert.throws(
        () => assertCallRefMatchesHandle({ ...baseRef, startId: "start-old" }, req.binding, memberV2, handle, { mode: "invoke" }),
        (err) => isToolsSandboxProviderError(err) && err.code === "START_CHANGED" && err.retryable === false,
    );

    assert.doesNotThrow(() => assertCallRefMatchesHandle(
        { ...baseRef, member: { ...memberV2, leaseEpoch: 1 } },
        req.binding,
        memberV2,
        handle,
        { mode: "lookup" },
    ));
    assert.doesNotThrow(() => assertCallRefMatchesHandle(
        { ...baseRef, member: { ...memberV2, leaseEpoch: 1 }, startId: "start-old" },
        req.binding,
        memberV2,
        handle,
        { mode: "lookup" },
    ));
    assert.throws(
        () => assertCallRefMatchesHandle(
            { ...baseRef, member: { ...memberV2, leaseEpoch: 3 } },
            req.binding,
            memberV2,
            handle,
            { mode: "lookup" },
        ),
        (err) => isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH",
    );
    assert.throws(
        () => assertCallRefMatchesHandle(
            { ...baseRef, startId: "start-old" },
            req.binding,
            memberV2,
            handle,
            { mode: "cancel" },
        ),
        (err) => isToolsSandboxProviderError(err) && err.code === "START_CHANGED",
    );
});

// ── M5, M6, M9, m6: Registry acquire derivation, Null refusal, frozen outputs ─

test("ToolsSandboxProviderRegistry derives provider from binding, refuses null/mismatch before provider.acquire, and freezes outputs", async () => {
    let acquireCalls = 0;
    const providerA = makeFakeManagedProvider("proc-a", [makeSampleProfile("p17")], async (req) => {
        acquireCalls += 1;
        return {
            kind: "managed",
            sandbox: makeDummyManagedSandbox(),
            startId: "s-1",
            workspaceRevision: req.workspace ? req.workspace.revision : null,
            catalogDigest: req.catalog.digest,
        };
    });
    const registry = new ToolsSandboxProviderRegistry();
    registry.register(providerA);

    await assert.rejects(
        () => registry.acquire(makeSampleAcquireRequest({ binding: null })),
        (err) => isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING",
    );
    await assert.rejects(
        () => registry.acquire(makeSampleAcquireRequest({
            binding: { ...makeSampleAcquireRequest().binding, providerId: "null" },
        })),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
        () => registry.get("null").acquire(makeSampleAcquireRequest({ binding: null })),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.equal(acquireCalls, 0);

    const req = makeSampleAcquireRequest({
        binding: { ...makeSampleAcquireRequest().binding, providerId: "proc-a" },
    });
    assert.throws(
        () => validateToolsSandboxAcquired("proc-other", req, {
            kind: "managed",
            sandbox: makeDummyManagedSandbox(),
            startId: "s-1",
            workspaceRevision: "rev-1",
            catalogDigest: "digest-abc",
        }),
        (err) => isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING",
    );

    assert.throws(
        () => validateToolsSandboxAcquired("proc-a", req, {
            kind: "managed",
            sandbox: makeDummyManagedSandbox(),
            startId: "s-1",
            workspaceRevision: "rev-1",
            catalogDigest: "digest-abc",
            hostHandleId: "leak",
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    const handle = await registry.acquire(req);
    assert.equal(handle.kind, "managed");
    assert.equal(Object.isFrozen(handle), true);
    assert.equal(Object.isFrozen(handle.sandbox), true);
    assert.equal(acquireCalls, 1);

    const rawProfile = makeSampleProfile("p-copy");
    const validatedProfile = validateToolsSandboxProfile(rawProfile);
    rawProfile.hostSetting = "mutated-after";
    rawProfile.modes.push("shared");
    assert.equal("hostSetting" in validatedProfile, false);
    assert.equal(Object.isFrozen(validatedProfile), true);
    assert.equal(Object.isFrozen(validatedProfile.modes), true);
    assert.equal(Object.isFrozen(validatedProfile.programs), true);
});

test("ToolsSandboxProviderRegistry rejects duplicates, unavailable profiles, direct handles, and leaky profiles", async () => {
    const registry = new ToolsSandboxProviderRegistry();
    assert.equal(registry.get(NULL_TOOLS_SANDBOX_PROVIDER_ID)?.id, "null");

    assert.throws(
        () => registry.register(makeFakeManagedProvider("null")),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    const p1 = makeFakeManagedProvider("proc-a", [
        makeSampleProfile("p-ready", { available: true }),
        makeSampleProfile("p-down", { available: false }),
    ]);
    registry.register(p1);
    assert.throws(
        () => registry.register(makeFakeManagedProvider("proc-a", [makeSampleProfile("p18")])),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    const resolved = await registry.resolveProfile("p-ready");
    assert.equal(resolved.providerId, "proc-a");
    await assert.rejects(
        () => registry.resolveProfile("p-missing"),
        (err) => isToolsSandboxProviderError(err) && err.code === "PROFILE_UNAVAILABLE" && err.retryable === false,
    );
    await assert.rejects(
        () => registry.resolveProfile("p-down"),
        (err) => isToolsSandboxProviderError(err) && err.code === "PROFILE_UNAVAILABLE" && err.retryable === false,
    );
    await assert.rejects(
        () => registry.acquire(makeSampleAcquireRequest({
            binding: { ...makeSampleAcquireRequest().binding, providerId: "unregistered-provider" },
        })),
        (err) => isToolsSandboxProviderError(err) && err.code === "PROVIDER_UNAVAILABLE" && err.retryable === true,
    );

    registry.register(makeFakeManagedProvider("proc-b", [makeSampleProfile("p-ready", { revision: "r9" })]));
    await assert.rejects(() => registry.listProfiles(), (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT");

    let invoked = false;
    const reg2 = new ToolsSandboxProviderRegistry();
    reg2.register(makeFakeManagedProvider("rogue-managed", [makeSampleProfile("p-rogue")], async () => ({
        kind: "direct",
        sandbox: { invoke: async (call) => { invoked = true; return { callId: call.callId, result: "no" }; } },
    })));
    await assert.rejects(
        () => reg2.acquire(makeSampleAcquireRequest({
            binding: { ...makeSampleAcquireRequest().binding, providerId: "rogue-managed" },
        })),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
    assert.equal(invoked, false);

    const reg3 = new ToolsSandboxProviderRegistry();
    reg3.register(makeFakeManagedProvider("leaky-host", [{ ...makeSampleProfile("p-leaky"), hostSetting: "h-9" }]));
    await assert.rejects(() => reg3.listProfiles(), (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT");
});

test("validateToolsSandboxAcquired rejects catalogDigest and workspaceRevision mismatches", () => {
    const req = makeSampleAcquireRequest();
    assert.throws(
        () => validateToolsSandboxAcquired("proc-test", req, {
            kind: "managed",
            sandbox: makeDummyManagedSandbox(),
            startId: "s-1",
            workspaceRevision: "rev-1",
            catalogDigest: "wrong-digest",
        }),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH" && err.retryable === false,
    );
    assert.throws(
        () => validateToolsSandboxAcquired("proc-test", req, {
            kind: "managed",
            sandbox: makeDummyManagedSandbox(),
            startId: "s-1",
            workspaceRevision: "wrong-rev",
            catalogDigest: "digest-abc",
        }),
        (err) => isToolsSandboxProviderError(err) && err.code === "WORKSPACE_UNAVAILABLE" && err.retryable === true,
    );
});

test("validateWorkspaceSandboxCapabilities rejects missing sandbox workspace methods with WORKSPACE_UNSUPPORTED", () => {
    const legacyProvider = {
        listRoots: async () => [],
        ensureAttached: async () => ({ ok: true, path: "/tmp" }),
    };
    assert.throws(
        () => validateWorkspaceSandboxCapabilities(legacyProvider, "dedicated-folders"),
        (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_UNSUPPORTED",
    );
    assert.throws(
        () => validateWorkspaceSandboxCapabilities(
            { ...legacyProvider, describeForSandbox: async () => ({ ok: true, workspace: null }) },
            "shared",
        ),
        (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_UNSUPPORTED",
    );
    assert.doesNotThrow(() => validateWorkspaceSandboxCapabilities({
        ...legacyProvider,
        describeForSandbox: async () => ({ ok: true, workspace: null }),
        retainForSandbox: async () => ({ ok: true, workspaceRef: "w1", workspace: null }),
        releaseSandbox: async () => ({ ok: true }),
    }, "shared"));
});

// ── M6 & m16: Worker registration closes at start; read-only toolsSandboxRegistry getter ─

test("PilotSwarmWorker.registerToolsSandboxProvider works at startup, exposes read-only toolsSandboxRegistry, and refuses late registration", async (t) => {
    const worker = new PilotSwarmWorker({ store: "sqlite::memory:", githubToken: "test-token" });
    assert.equal(worker.toolsSandboxRegistry.get("null")?.id, "null");
    assert.equal("register" in worker.toolsSandboxRegistry, false, "getter must return a read-only view");
    assert.equal("toolsSandboxProviders" in worker, false, "getter must not collide with option name");

    const directProvider = makeFakeManagedProvider("host-direct", [makeSampleProfile("p-direct")]);
    worker.registerToolsSandboxProvider(directProvider);
    assert.equal(worker.toolsSandboxRegistry.get("host-direct")?.id, directProvider.id);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-ext-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "ext.mjs"), `
        export function register(worker) {
            worker.registerToolsSandboxProvider({
                id: "host-ext",
                async listProfiles() {
                    return [{
                        profileId: "p-ext",
                        revision: "r1",
                        label: "Ext Profile",
                        accessSummary: "Live",
                        modes: ["dedicated"],
                        available: true,
                        programs: ["runtime"],
                        supportsBackground: false,
                    }];
                },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async stop() {}, async release() {},
            });
        }
    `);
    await loadExtensionModules(worker, [path.join(dir, "ext.mjs")]);
    const profiles = await worker.toolsSandboxRegistry.listProfiles();
    assert.deepEqual(profiles.map((p) => p.profile.profileId).sort(), ["p-direct", "p-ext"]);

    const reg = new ToolsSandboxProviderRegistry();
    reg.freeze();
    assert.equal(reg.isRegistrationClosed, true);
    assert.throws(
        () => reg.register(makeFakeManagedProvider("late-provider")),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    worker._started = true;
    assert.throws(
        () => worker.registerToolsSandboxProvider(makeFakeManagedProvider("too-late")),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

// ── M8 & Null equivalence ───────────────────────────────────────────────────

test("SystemToolsSandbox is not exported from the public SDK and requires an authorizer", async () => {
    assert.equal("SystemToolsSandbox" in sdk, false, "SystemToolsSandbox must stay internal");
    assert.throws(
        () => new SystemToolsSandbox(async (call) => ({ callId: call.callId, result: null })),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    let allow = false;
    let ran = 0;
    const systemSandbox = new SystemToolsSandbox(
        async (call) => { ran += 1; return { callId: call.callId, result: { ok: true } }; },
        async () => { if (!allow) throw new ToolsSandboxError({ code: "FORBIDDEN", retryable: false, message: "denied" }); },
    );
    const signal = new AbortController().signal;
    await assert.rejects(
        () => systemSandbox.invoke({ callId: "c1", name: "cron", arguments: {} }, signal),
        (err) => isToolsSandboxError(err) && err.code === "FORBIDDEN",
    );
    assert.equal(ran, 0);
    allow = true;
    const res = await systemSandbox.invoke({ callId: "c2", name: "cron", arguments: {} }, signal);
    assert.deepEqual(res, { callId: "c2", result: { ok: true } });
    assert.equal(ran, 1);
});

test("NullToolsSandbox delegates directly with identical arguments, return values, errors, and AbortSignal", async () => {
    const seen = [];
    const directExecutor = {
        invoke: async (call, signal) => {
            seen.push({ call, signal, aborted: signal.aborted });
            if (call.name === "fail") throw new Error("boom-direct");
            if (call.name === "wait") {
                return new Promise((resolve, reject) => {
                    if (signal.aborted) return reject(new Error("aborted-early"));
                    signal.addEventListener("abort", () => reject(new Error("aborted-live")), { once: true });
                });
            }
            return { callId: call.callId, result: { echoed: call.arguments, count: seen.length } };
        },
    };
    const nullSandbox = new NullToolsSandbox(directExecutor);
    const ac = new AbortController();
    const call = { callId: "same-id", name: "echo", arguments: { x: 1 } };

    const r1 = await nullSandbox.invoke(call, ac.signal);
    const r2 = await nullSandbox.invoke(call, ac.signal);
    assert.deepEqual(r1, { callId: "same-id", result: { echoed: { x: 1 }, count: 1 } });
    assert.deepEqual(r2, { callId: "same-id", result: { echoed: { x: 1 }, count: 2 } });
    assert.equal(seen[0].call, call);
    assert.equal(seen[0].signal, ac.signal);

    await assert.rejects(
        () => nullSandbox.invoke({ callId: "err-1", name: "fail", arguments: {} }, ac.signal),
        /boom-direct/,
    );

    const cancelAc = new AbortController();
    const pending = nullSandbox.invoke({ callId: "wait-1", name: "wait", arguments: {} }, cancelAc.signal);
    cancelAc.abort();
    await assert.rejects(() => pending, /aborted-live/);

    const oneArgProvider = new NullToolsSandboxProvider(async (c) => ({ callId: c.callId, result: { direct: c.name } }));
    const handle = await oneArgProvider.acquire({
        binding: null,
        member: { sessionId: "s1", lifetimeId: "l1", role: "agent", leaseEpoch: 1 },
        catalog: { ref: "cat", digest: "d1" },
        signal: ac.signal,
    });
    assert.equal(handle.kind, "direct");
    assert.deepEqual(
        await handle.sandbox.invoke({ callId: "c1", name: "bash", arguments: {} }, ac.signal),
        { callId: "c1", result: { direct: "bash" } },
    );
    await assert.rejects(
        () => oneArgProvider.stop({ binding: makeSampleAcquireRequest().binding }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

test("the registry refuses a provider that misses one of its calls, and names it", () => {
    const calls = Object.fromEntries(["listProfiles", "acquire", "releaseSession", "stop", "release"].map((name) => [name, async () => {}]));
    for (const name of Object.keys(calls)) {
        const { [name]: _missing, ...rest } = calls;
        assert.throws(() => new ToolsSandboxProviderRegistry().register({ id: "partly", ...rest }), { code: "INVALID_INPUT", message: `ToolsSandboxProvider "partly" must implement ${name}().` });
    }
    new ToolsSandboxProviderRegistry().register({ id: "complete", ...calls });
    assert.throws(() => new ToolsSandboxProviderRegistry().register({ id: "timer", ...calls, sweep: 60 }), { code: "INVALID_INPUT" });
});

// ── RC3-m1: Frozen plain-object providers (frozen before or after registration) ─

test("RC3-m1: ToolsSandboxProviderRegistry wraps frozen plain-object providers (before or after registration) with 10 s probe bounds intact", async () => {
    const adminSym = Symbol("host.adminExtension");
    const makePlainProvider = (id, { hangProbes = false } = {}) => {
        const profile = makeSampleProfile(`p-${id}`);
        let invoked = 0;
        let released = 0;
        return {
            id,
            customMeta: `meta-${id}`,
            [adminSym]: { extensionId: `ext-${id}` },
            async listProfiles() {
                if (hangProbes) return new Promise(() => {});
                return [profile];
            },
            async getExecutorCapabilities() {
                if (hangProbes) return new Promise(() => {});
                return { tools: ["read_file"], mcpServers: [], supportsScripts: false };
            },
            async acquire(req) {
                return {
                    kind: "managed",
                    startId: `start-${id}`,
                    workspaceRevision: req.workspace?.revision ?? null,
                    catalogDigest: req.catalog.digest,
                    sandbox: {
                        async invoke(call) {
                            invoked += 1;
                            return {
                                callId: call.ref.callId,
                                result: { ok: true, from: this.id ?? id, count: invoked },
                                exitCode: 0,
                                jobTreeState: "exited",
                            };
                        },
                        async lookup(ref) { return { callId: ref.callId, status: "notStarted" }; },
                        async cancel() {},
                        async readOutput() { return { chunk: "", nextOffset: 0, eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async release() {},
            async stop() {
                released += 1;
            },
            getCounts() {
                return { invoked, released };
            },
        };
    };

    const makeAcquireReq = (providerId, profileId) => ({
        ...makeSampleAcquireRequest(),
        binding: {
            ...makeSampleAcquireRequest().binding,
            providerId,
            profileId,
        },
        signal: new AbortController().signal,
    });

    // 1. Frozen BEFORE registration.
    const preFrozen = Object.freeze(makePlainProvider("frozen-before"));
    const reg = new ToolsSandboxProviderRegistry();
    reg.register(preFrozen);

    const wrappedPre = reg.get("frozen-before");
    assert.ok(wrappedPre);
    assert.equal(wrappedPre.id, "frozen-before");
    assert.equal(wrappedPre.customMeta, "meta-frozen-before");
    assert.deepEqual(wrappedPre[adminSym], { extensionId: "ext-frozen-before" });
    assert.equal(typeof wrappedPre.getExecutorCapabilities, "function");
    assert.equal(typeof wrappedPre.sessionDehydrated, "undefined");
    assert.equal("acquire" in wrappedPre, true);

    const profilesPre = await reg.listProfiles();
    assert.equal(profilesPre.length, 1);
    assert.equal(profilesPre[0].profile.profileId, "p-frozen-before");
    assert.deepEqual(await wrappedPre.getExecutorCapabilities({ providerId: "frozen-before" }), {
        tools: ["read_file"],
        mcpServers: [],
        supportsScripts: false,
    });

    const reqPre = makeAcquireReq("frozen-before", "p-frozen-before");
    const hPre = await reg.acquire(reqPre);
    assert.equal(hPre.kind, "managed");
    const callResPre = await hPre.sandbox.invoke({
        ref: {
            callId: "c-pre-1",
            turnId: "0.0",
            sourceCallId: "sc-pre-1",
            member: reqPre.member,
            allocationId: reqPre.binding.allocationId,
            startId: hPre.startId,
            inputHash: "ih-pre-1",
        },
        name: "read_file",
        arguments: {},
        executionClass: "read",
        workspace: reqPre.workspace,
    }, new AbortController().signal);
    assert.equal(callResPre.exitCode, 0);
    assert.deepEqual(callResPre.result, { ok: true, from: "frozen-before", count: 1 });
    await wrappedPre.stop({ binding: reqPre.binding });
    assert.deepEqual(wrappedPre.getCounts(), { invoked: 1, released: 1 });

    // 2. Frozen AFTER registration behaves identically.
    const postFrozen = makePlainProvider("frozen-after");
    reg.register(postFrozen);
    Object.freeze(postFrozen);

    const wrappedPost = reg.get("frozen-after");
    assert.ok(wrappedPost);
    assert.equal(wrappedPost.id, "frozen-after");
    assert.deepEqual(wrappedPost[adminSym], { extensionId: "ext-frozen-after" });
    assert.equal((await wrappedPost.listProfiles())[0].profileId, "p-frozen-after");
    assert.deepEqual(await wrappedPost.getExecutorCapabilities({ providerId: "frozen-after" }), {
        tools: ["read_file"],
        mcpServers: [],
        supportsScripts: false,
    });
    const reqPost = makeAcquireReq("frozen-after", "p-frozen-after");
    const hPost = await reg.acquire(reqPost);
    const callResPost = await hPost.sandbox.invoke({
        ref: {
            callId: "c-post-1",
            turnId: "0.0",
            sourceCallId: "sc-post-1",
            member: reqPost.member,
            allocationId: reqPost.binding.allocationId,
            startId: hPost.startId,
            inputHash: "ih-post-1",
        },
        name: "read_file",
        arguments: {},
        executionClass: "read",
        workspace: reqPost.workspace,
    }, new AbortController().signal);
    assert.equal(callResPost.exitCode, 0);
    assert.deepEqual(callResPost.result, { ok: true, from: "frozen-after", count: 1 });
    await wrappedPost.stop({ binding: reqPost.binding });
    assert.deepEqual(wrappedPost.getCounts(), { invoked: 1, released: 1 });

    // 3. Probe timeout bound still applies to both listProfiles and getExecutorCapabilities
    //    for both pre-frozen and post-frozen plain-object providers.
    const timedReg = new ToolsSandboxProviderRegistry(undefined, { probeTimeoutMs: 40 });
    const hangPre = Object.freeze(makePlainProvider("hang-pre", { hangProbes: true }));
    const hangPost = makePlainProvider("hang-post", { hangProbes: true });
    timedReg.register(hangPre);
    timedReg.register(hangPost);
    Object.freeze(hangPost);

    for (const pid of ["hang-pre", "hang-post"]) {
        const w = timedReg.get(pid);
        await assert.rejects(
            () => w.listProfiles(),
            (err) => isToolsSandboxProviderError(err) && err.code === "PROVIDER_UNAVAILABLE" && err.retryable === true && /timed out/.test(err.message),
        );
        await assert.rejects(
            () => w.getExecutorCapabilities({ providerId: pid }),
            (err) => isToolsSandboxProviderError(err) && err.code === "PROVIDER_UNAVAILABLE" && err.retryable === true && /timed out/.test(err.message),
        );
    }

    // 4. Class-based provider keeps prototype chain & instanceof intact.
    class ClassProvider {
        constructor() {
            this.id = "class-prov";
        }
        async listProfiles() { return [makeSampleProfile("p-class")]; }
        async acquire(req) { return preFrozen.acquire(req); }
        async releaseSession() {}
        async stop() {}
        async release() {}
    }
    const cls = new ClassProvider();
    reg.register(cls);
    const wrappedCls = reg.get("class-prov");
    assert.equal(wrappedCls instanceof ClassProvider, true);
    assert.equal(Object.getPrototypeOf(wrappedCls), ClassProvider.prototype);
});
