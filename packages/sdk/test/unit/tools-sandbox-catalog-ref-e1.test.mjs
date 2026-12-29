/**
 * E1 RED -> GREEN unit tests:
 *   - `catalog.ref` and `catalog.digest` must satisfy `isValidToolsSandboxIdentifier`
 *     (`TOOLS_SANDBOX_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/`, NO `@`).
 *   - SDK (`ToolsSandboxProviderRegistry.acquire` & `ToolsSandboxDispatcher`) fails closed
 *     with `INVALID_INPUT` BEFORE calling `provider.acquire`.
 *   - Reference provider (`SupervisedProcessToolsSandboxProvider`) validates `catalog.ref`
 *     and `catalog.digest` on `acquire` and rejects invalid identifiers with `INVALID_INPUT`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ToolsSandboxProviderRegistry,
    isValidToolsSandboxIdentifier,
    buildToolsSandboxCatalogRef,
    validateToolsSandboxCatalog,
} from "../../dist/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const VALID_DIGEST = "a".repeat(64);

describe("E1: ToolsSandbox catalog.ref and catalog.digest identifier validation", () => {
    it("buildToolsSandboxCatalogRef produces only valid TOOLS_SANDBOX_IDENTIFIER_RE identifiers (never @)", () => {
        const agentRef = buildToolsSandboxCatalogRef("aks-ordinary", "v1", "0.8.26");
        const ctrlRef = buildToolsSandboxCatalogRef("aks-ordinary", "v1", "control");
        const longRef = buildToolsSandboxCatalogRef("p".repeat(120), "r".repeat(120), "v2");

        assert.equal(agentRef.includes("@"), false, `agentRef must not contain '@': ${agentRef}`);
        assert.equal(ctrlRef.includes("@"), false, `ctrlRef must not contain '@': ${ctrlRef}`);
        assert.equal(isValidToolsSandboxIdentifier(agentRef), true, `invalid agentRef: ${agentRef}`);
        assert.equal(isValidToolsSandboxIdentifier(ctrlRef), true, `invalid ctrlRef: ${ctrlRef}`);
        assert.equal(isValidToolsSandboxIdentifier(longRef), true, `overlong ref must still be a valid identifier: ${longRef}`);
    });

    it("validateToolsSandboxCatalog and ToolsSandboxProviderRegistry.acquire fail closed BEFORE calling provider.acquire", async () => {
        assert.throws(
            () => validateToolsSandboxCatalog({ ref: "aks-ordinary@v1:0.8.26", digest: VALID_DIGEST }),
            (err) => err?.code === "INVALID_INPUT",
        );
        assert.throws(
            () => validateToolsSandboxCatalog({ ref: "aks-ordinary:v1:0.8.26", digest: "bad@digest!" }),
            (err) => err?.code === "INVALID_INPUT",
        );

        let providerAcquireCalls = 0;
        const registry = new ToolsSandboxProviderRegistry();
        registry.register({
            id: "spy-aks",
            async listProfiles() {
                return [{
                    profileId: "aks-ordinary",
                    revision: "v1",
                    label: "AKS Ordinary",
                    accessSummary: "isolated",
                    modes: ["dedicated"],
                    available: true,
                    programs: ["bash"],
                    supportsBackground: false,
                }];
            },
            async acquire() {
                providerAcquireCalls += 1;
                throw new Error("provider.acquire must never be called with an invalid catalog.ref");
            },
            async releaseSession() {}, async stop() {}, async release() {},
        });

        await assert.rejects(
            () => registry.acquire({
                binding: {
                    sandboxId: "sb-e1",
                    providerId: "spy-aks",
                    profileId: "aks-ordinary",
                    profileRevision: "v1",
                    allocationId: "alloc-e1",
                    ownerId: "entra:ana",
                    lifetime: "dedicated",
                },
                member: { sessionId: "sess-e1", lifetimeId: "life-e1", role: "agent", leaseEpoch: 1 },
                catalog: { ref: "aks-ordinary@v1:0.8.26", digest: VALID_DIGEST },
                signal: new AbortController().signal,
            }),
            (err) => err?.code === "INVALID_INPUT",
        );
        assert.equal(providerAcquireCalls, 0, "SDK must reject invalid catalog.ref before calling provider.acquire");
    });

    it("SupervisedProcessToolsSandboxProvider validates catalog.ref and catalog.digest on acquire", async () => {
        const provider = new SupervisedProcessToolsSandboxProvider();
        try {
            const [profile] = await provider.listProfiles();
            const binding = {
                sandboxId: "sb-proc-e1",
                providerId: provider.id,
                profileId: profile.profileId,
                profileRevision: profile.revision,
                allocationId: "alloc-proc-e1",
                ownerId: "entra:ana",
                lifetime: "dedicated",
            };
            const member = { sessionId: "sess-proc-e1", lifetimeId: "life-proc-e1", role: "agent", leaseEpoch: 1 };
            const signal = new AbortController().signal;

            await assert.rejects(
                () => provider.acquire({
                    binding,
                    member,
                    catalog: { ref: "aks-ordinary@v1:0.8.26", digest: VALID_DIGEST },
                    signal,
                }),
                (err) => err?.code === "INVALID_INPUT",
                "reference provider must reject catalog.ref containing '@'",
            );

            await assert.rejects(
                () => provider.acquire({
                    binding,
                    member,
                    catalog: { ref: "aks-ordinary:v1:0.8.26", digest: "bad digest with spaces" },
                    signal,
                }),
                (err) => err?.code === "INVALID_INPUT",
                "reference provider must reject invalid catalog.digest",
            );
        } finally {
            await provider.disposeAll?.();
        }
    });
});
