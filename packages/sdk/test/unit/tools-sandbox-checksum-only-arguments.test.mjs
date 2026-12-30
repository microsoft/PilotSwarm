/**
 * A sandbox call whose arguments the journal must not keep (the files of a skill that `load_skill` copies): the journal
 * has only their checksum, and a call that never started ends as cancelled after a restart of the worker.
 *
 * Run: node --test packages/sdk/test/unit/tools-sandbox-checksum-only-arguments.test.mjs
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    ToolsSandboxDispatcher, ToolsSandboxProviderError, ToolsSandboxProviderRegistry, computeToolsSandboxInputHash,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const CATALOG = { ref: "fixture:1", digest: "a".repeat(64) };
const WORKSPACE = {
    workspaceRef: "wsref:box", revision: "wrev-1",
    folders: [{ name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart", readOnly: false, required: true }],
    workingDirectory: { folder: "work", relativePath: "" },
};
const ARGS = { sourceRef: "src:cart", relativePath: "a.txt", content: "text-of-a-skill" };
const KEY = { sandboxId: "box", lifetimeId: "life-1", role: "agent", callId: "call-1" };

const cleanups = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function harness() {
    const dir = mkdtempSync(path.join(tmpdir(), "ps-checksum-only-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cart = path.join(dir, "cart");
    mkdirSync(cart);
    const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:cart": cart } });
    const state = { dropNext: false, takeover: false, calls: 0 };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: provider.id, listProfiles: () => provider.listProfiles(), releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
        async acquire(req) {
            if (state.takeover && req.intent === "reconcile") {
                state.takeover = false;
                throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "another worker owns the channel" });
            }
            const handle = await provider.acquire(req);
            return { ...handle, sandbox: { ...handle.sandbox, async invoke(call, signal) {
                if (state.dropNext) {
                    state.dropNext = false;
                    state.takeover = true;
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "dropped before arrival" });
                }
                state.calls++;
                return handle.sandbox.invoke(call, signal);
            } } };
        },
    });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({
        sandboxId: "box", ownerId: "entra:ana", providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1",
        workspaceRef: "wsref:box", workspaceRevision: "wrev-1",
    });
    authority.bindSession({ sessionId: "s", lifetimeId: "life-1", kind: "dedicated", sandboxId: "box" });
    cleanups.push(async () => provider.stop({ binding: await authority.getToolsSandbox("box") }));
    const worker = (ownerId) => new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId });
    const write = (dispatcher, more = {}) => dispatcher.invoke({
        sessionId: "s", role: "agent", callId: "call-1", turnId: "0.0", sourceCallId: "src-1", name: "write_file", arguments: ARGS,
        executionClass: "write", catalog: CATALOG, workspace: WORKSPACE, checksumOnlyArguments: true, ...more,
    });
    return { cart, state, journal, worker, write };
}

describe("a sandbox call whose arguments the journal does not keep", () => {
    it("runs with its arguments, and the journal has only a checksum", async () => {
        const { cart, journal, worker, write } = harness();
        await write(worker("a"));
        assert.equal(readFileSync(path.join(cart, "a.txt"), "utf8"), ARGS.content);
        const record = await journal.getCall(KEY);
        assert.equal(record.status, "completed");
        assert.deepEqual(JSON.parse(record.argumentsCanonical), { inputSha256: computeToolsSandboxInputHash("write_file", ARGS) });
        assert.equal(record.inputHash, computeToolsSandboxInputHash("write_file", ARGS));
        assert.ok(!JSON.stringify(record).includes(ARGS.content));
    });

    it("that never started is not started after a restart, and does not block the session", async () => {
        const { cart, state, journal, worker, write } = harness();
        state.dropNext = true;
        await assert.rejects(write(worker("a")), (error) => error.code === "STALE_EPOCH");
        assert.equal((await journal.getCall(KEY)).status, "pending");

        const next = worker("b");
        const swept = await next.reconcileOutstandingCalls({ sessionId: "s", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.equal(swept.blocked, false);
        assert.deepEqual(swept.resolved.map(({ callId, status }) => [callId, status]), [["call-1", "failed"]]);
        assert.equal(state.calls, 0);
        assert.equal(existsSync(path.join(cart, "a.txt")), false);
        // The folder is free again: a new call writes.
        await write(next, { callId: "call-2", sourceCallId: "src-2" });
        assert.equal(readFileSync(path.join(cart, "a.txt"), "utf8"), ARGS.content);
    });
});
