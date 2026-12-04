/**
 * Which Copilot SDK runs a session (copilot.sdk_v2). Each manager gets one
 * real client per SDK (createCopilotClient tags it), with its runtime calls
 * replaced, so every assertion names the client that actually created or
 * resumed the session. Managers share one catalog whose claim behaves like
 * claimSessionCopilotSdk, and one state directory, as workers share the
 * catalog and the session store.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { byokSessionOptions, catalogModelName, createCopilotClient } from "../../src/copilot-client.ts";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { CopilotClient as LegacyCopilotClient } from "@github/copilot-sdk";
import {
    copilotSdkFleetReady, newSessionCopilotSdk, readCopilotSdkMarker, resolveCopilotSdkV2, workerCopilotSdk, writeCopilotSdkMarker,
} from "../../src/copilot-sdk-flag.ts";

const owner = { provider: "test", subject: "user-1" };
const SID = "s1";
const cleanups = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stateDir() {
    const dir = mkdtempSync(join(tmpdir(), "ps-copilot-sdk-flag-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** Saved runtime state for SID: a runtime file, and the SDK marker when `sdk` is given. */
function savedState(dir, sdk, epoch = 0) {
    mkdirSync(join(dir, SID), { recursive: true });
    writeFileSync(join(dir, SID, "events.jsonl"), "{}\n");
    if (sdk) writeCopilotSdkMarker(join(dir, SID), sdk, epoch);
}

/** One catalog row, shared by every manager; `faults` injects claim and read failures. */
function sharedCatalog({ claim = null, transcriptEpoch = 0 } = {}) {
    const row = { claim, transcriptEpoch };
    const faults = { claim: null, read: null };
    const calls = { claims: [] };
    const catalog = {
        getSession: async () => {
            if (faults.read) throw faults.read;
            return {
                sessionId: SID, owner, isSystem: false, parentSessionId: null, rootSessionId: SID,
                transcriptEpoch: row.transcriptEpoch, copilotSdkClaim: row.claim ? { ...row.claim } : null,
            };
        },
        claimSessionCopilotSdk: async (_id, epoch, sdk) => {
            calls.claims.push([epoch, sdk]);
            if (!row.claim || row.claim.epoch < epoch) row.claim = { sdk, epoch };
            if (faults.claim) throw faults.claim;
            return { ...row.claim };
        },
        getUserRole: async () => ({ role: "user", seenAt: new Date() }),
        getUserGitHubCopilotKey: async () => null,
        recordEvents: async () => {},
    };
    return { row, faults, calls, catalog };
}

/** A worker: a manager with one tagged client per SDK and its own setting, flag and fleet view. */
function worker(dir, shared, { setting, flag = false, fleetReady = true, sessionStore = null } = {}) {
    const log = [];
    const manager = new SessionManager("test-token", sessionStore, { nativeSubagents: "off", ...(setting ? { copilotSdkV2: setting } : {}) }, dir);
    cleanups.push(() => manager.shutdown().catch(() => undefined));
    for (const copilotSdk of [1, 2]) {
        const client = createCopilotClient({ copilotSdk, github: { useLoggedInUser: false } });
        Object.assign(client, {
            start: async () => {},
            stop: async () => [],
            createSession: async config => {
                log.push(["create", copilotSdk, config.sessionId]);
                mkdirSync(join(dir, config.sessionId), { recursive: true });
                writeFileSync(join(dir, config.sessionId, "events.jsonl"), "{}\n");
                return {};
            },
            resumeSession: async sessionId => { log.push(["resume", copilotSdk, sessionId]); return {}; },
            deleteSession: async () => {},
        });
        manager.client = client;
    }
    if (shared) manager.setSessionCatalog(shared.catalog);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    manager.setFeatureFlagCache({
        resolve: key => ({ enabled: key === "copilot.sdk_v2" ? flag : false, source: "user", revision: "1", stale: false }),
        onChange: () => () => {},
        state: {},
    });
    manager.setCopilotSdkFleetReady(fleetReady);
    // Each turn ends cold: nothing stays warm between turns, as on a worker that lost the session.
    const turn = async (turnIndex, extra = {}) => {
        await manager.getOrCreate(SID, {}, { turnIndex, ...extra });
        await manager.dropWarmSession(SID);
    };
    return { manager, log, turn };
}

describe("Copilot SDK settings", () => {
    it("resolves the worker setting and the new-session choice", () => {
        expect(resolveCopilotSdkV2(undefined)).toBe("off");
        expect(resolveCopilotSdkV2("")).toBe("off");
        for (const value of ["off", "flag", "force"]) expect(resolveCopilotSdkV2(value)).toBe(value);
        expect(() => resolveCopilotSdkV2("on")).toThrow(/must be off, flag or force/);
        expect([newSessionCopilotSdk("off", true), newSessionCopilotSdk("flag", false), newSessionCopilotSdk("flag", true), newSessionCopilotSdk("force", false)])
            .toEqual([1, 1, 2, 2]);
        expect([workerCopilotSdk("off"), workerCopilotSdk("flag"), workerCopilotSdk("force")]).toEqual([1, 1, 2]);
    });

    it("is fleet ready only when every registered worker reports the SDK 2 capability", () => {
        const row = (id, capability) => ({ workerNodeId: id,
            state: { "feature-flags": capability ? { copilotSdkV2Capability: capability } : {} } });
        expect(copilotSdkFleetReady([row("a", "off"), row("b", "force")])).toEqual({ ready: true, blocking: [] });
        expect(copilotSdkFleetReady([row("a", "flag"), row("old", undefined)])).toEqual({ ready: false, blocking: ["old"] });
        const silent = { workerNodeId: "silent", updatedAt: new Date(Date.now() - 10 * 60_000), state: null };
        expect(copilotSdkFleetReady([row("a", "flag"), silent]), "a worker whose heartbeat stopped may still take turns")
            .toEqual({ ready: false, blocking: ["silent"] });
    });

    it("pools a client an embedder made directly under its own SDK only", async () => {
        const keysFor = client => {
            const manager = new SessionManager("test-token", null, { nativeSubagents: "off" }, stateDir());
            cleanups.push(() => manager.shutdown().catch(() => undefined));
            manager.client = client;
            return [...manager.clients.keys()];
        };
        const sdk2Keys = keysFor(new CopilotClient({ mode: "coding-agent", github: { useLoggedInUser: false } }));
        expect(sdk2Keys.length).toBeGreaterThan(0);
        expect(sdk2Keys.every(key => key.startsWith("copilot-sdk-2\0"))).toBe(true);
        const sdk1Keys = keysFor(createCopilotClient({ copilotSdk: 1, github: { useLoggedInUser: false } }));
        expect(sdk1Keys.length).toBeGreaterThan(0);
        expect(sdk1Keys.some(key => key.startsWith("copilot-sdk-2\0"))).toBe(false);

        // An SDK 1 client an embedder built directly is adopted: it pools as SDK 1
        // and receives SDK 1 option names, as before SDK 2.
        const raw = new LegacyCopilotClient({ useLoggedInUser: false });
        let received;
        raw.createSession = async config => { received = config; return {}; };
        const rawKeys = keysFor(raw);
        expect(rawKeys.length).toBeGreaterThan(0);
        expect(rawKeys.some(key => key.startsWith("copilot-sdk-2\0"))).toBe(false);
        await raw.createSession({ sessionId: SID, ...byokSessionOptions({ type: "openai", baseUrl: "https://example.invalid/v1" }, "org/model", undefined, 1) });
        expect(received.model).toBe("org/model");
        expect(received.provider).toMatchObject({ type: "openai", baseUrl: "https://example.invalid/v1" });
        expect(received.inference).toBeUndefined();
        expect(keysFor(raw), "adopting twice changes nothing").toEqual(rawKeys);
    });

    it("reads the marker strictly: absent is SDK 1 state, unreadable is unknown", () => {
        const dir = join(stateDir(), SID);
        expect(readCopilotSdkMarker(dir)).toBe(null);
        writeCopilotSdkMarker(dir, 2, 3);
        expect(readCopilotSdkMarker(dir)).toEqual({ sdk: 2, epoch: 3 });
        for (const content of ["{", JSON.stringify({ sdk: 3, epoch: 0 }), JSON.stringify({ sdk: 2 })]) {
            writeFileSync(join(dir, ".ps-copilot-sdk"), content);
            expect(() => readCopilotSdkMarker(dir)).toThrow(/not valid/);
        }
    });
});

describe("Copilot SDK of a session (copilot.sdk_v2)", () => {
    it("creates on SDK 1 while the flag is off, and claims it", async () => {
        const dir = stateDir();
        const shared = sharedCatalog();
        const a = worker(dir, shared, { setting: "flag" });
        await a.turn(0);
        expect(a.log).toEqual([["create", 1, SID]]);
        expect(shared.row.claim).toEqual({ sdk: 1, epoch: 0 });
        expect(readCopilotSdkMarker(join(dir, SID)), "SDK 1 state is not marked, as before").toBe(null);
    });

    it("creates on SDK 2 when the owner's flag is on and every worker can run it", async () => {
        const dir = stateDir();
        const shared = sharedCatalog();
        const a = worker(dir, shared, { setting: "flag", flag: true });
        await a.turn(0);
        expect(a.log).toEqual([["create", 2, SID]]);
        expect(shared.row.claim).toEqual({ sdk: 2, epoch: 0 });
        expect(readCopilotSdkMarker(join(dir, SID))).toEqual({ sdk: 2, epoch: 0 });
    });

    it("ignores the owner's flag until the operator sets the worker to flag", async () => {
        const shared = sharedCatalog();
        const a = worker(stateDir(), shared, { flag: true });
        await a.turn(0);
        expect(a.log).toEqual([["create", 1, SID]]);
        expect(shared.row.claim).toEqual({ sdk: 1, epoch: 0 });
    });

    it("keeps new sessions on SDK 1 while a registered worker cannot run SDK 2, even under force", async () => {
        for (const options of [{ setting: "flag", flag: true, fleetReady: false }, { setting: "force", fleetReady: false }]) {
            const shared = sharedCatalog();
            const a = worker(stateDir(), shared, options);
            await a.turn(0);
            expect(a.log).toEqual([["create", 1, SID]]);
            expect(shared.row.claim).toEqual({ sdk: 1, epoch: 0 });
        }
    });

    it("resumes on the claimed SDK on a cold worker with the opposite policy", async () => {
        const dir = stateDir();
        const shared = sharedCatalog();
        await worker(dir, shared, { setting: "force" }).turn(0);
        const b = worker(dir, shared, { setting: "off" });
        await b.turn(1);
        expect(b.log).toEqual([["resume", 2, SID]]);
        writeCopilotSdkMarker(join(dir, SID), 1, 0);
        const c = worker(dir, sharedCatalog({ claim: { sdk: 1, epoch: 0 } }), { setting: "force" });
        await c.turn(1);
        expect(c.log).toEqual([["resume", 1, SID]]);
    });

    it("follows a regeneration made on another worker when the first worker gets the session back", async () => {
        const dir = stateDir();
        const shared = sharedCatalog();
        const a = worker(dir, shared, { setting: "off" });
        await a.turn(0);
        await a.turn(1);
        const b = worker(dir, shared, { setting: "force" });
        shared.row.transcriptEpoch = 1;
        await b.turn(2, { transcriptEpoch: 1, epochStart: true });
        expect(b.log).toEqual([["create", 2, SID]]);
        expect(shared.row.claim).toEqual({ sdk: 2, epoch: 1 });
        await a.turn(3, { transcriptEpoch: 1 });
        expect(a.log).toEqual([["create", 1, SID], ["resume", 1, SID], ["resume", 2, SID]]);
        // And back: a regeneration on the SDK 1 worker claims generation 2 for SDK 1.
        shared.row.transcriptEpoch = 2;
        await a.turn(4, { transcriptEpoch: 2, epochStart: true });
        expect(shared.row.claim).toEqual({ sdk: 1, epoch: 2 });
        await b.turn(5, { transcriptEpoch: 2 });
        expect(b.log.at(-1)).toEqual(["resume", 1, SID]);
    });

    it("runs a racing attempt on the SDK that won the claim, not the one it wanted", async () => {
        const shared = sharedCatalog({ claim: { sdk: 1, epoch: 0 } });
        const a = worker(stateDir(), shared, { setting: "force" });
        await a.turn(0);
        expect(shared.calls.claims).toEqual([[0, 2]]);
        expect(a.log).toEqual([["create", 1, SID]]);
        expect(shared.row.claim).toEqual({ sdk: 1, epoch: 0 });
    });

    it("runs a recovery that names no generation on the live generation's claim", async () => {
        const dir = stateDir();
        const shared = sharedCatalog({ claim: { sdk: 2, epoch: 1 }, transcriptEpoch: 1 });
        savedState(dir, 2, 1);
        const a = worker(dir, shared, { setting: "off" });
        await a.manager.getOrCreate(SID, {}, {});
        await a.manager.dropWarmSession(SID);
        expect(a.log, "a re-resume without turnIndex or epoch").toEqual([["resume", 2, SID]]);
        await a.turn(0);
        expect(a.log.at(-1), "a recreate at turn 0 without an epoch").toEqual(["create", 2, SID]);
        expect(shared.calls.claims).toEqual([[1, 1]]);
        expect(readCopilotSdkMarker(join(dir, SID))).toEqual({ sdk: 2, epoch: 1 });
    });

    it("fails, creating nothing, when the state's marker cannot be read", async () => {
        const dir = stateDir();
        savedState(dir);
        writeFileSync(join(dir, SID, ".ps-copilot-sdk"), "{");
        const a = worker(dir, sharedCatalog({ claim: { sdk: 1, epoch: 0 } }));
        await expect(a.turn(1)).rejects.toThrow(/marker .* is not valid/);
        const b = worker(dir, null, { setting: "force" });
        await expect(b.turn(1), "without a catalog").rejects.toThrow(/marker .* is not valid/);
        expect([...a.log, ...b.log]).toEqual([]);
    });

    it("never creates over another SDK's state on the path without a turn index", async () => {
        const dir = stateDir();
        const store = {
            exists: async () => true,
            hydrate: async () => savedState(dir, 2, 0),
            dehydrate: async () => {}, checkpoint: async () => {},
        };
        const a = worker(dir, sharedCatalog({ claim: { sdk: 1, epoch: 0 } }), { sessionStore: store });
        await expect(a.manager.getOrCreate(SID, {}, {})).rejects.toThrow(/written by Copilot SDK 2, but the session runs on SDK 1/);
        expect(a.log).toEqual([]);
        expect(readCopilotSdkMarker(join(dir, SID))).toEqual({ sdk: 2, epoch: 0 });

        // A restore that wrote the other SDK's files and then failed is not relabelled by a create.
        const dir2 = stateDir();
        const partial = { ...store, hydrate: async () => { savedState(dir2, 2, 0); throw new Error("truncated archive"); } };
        const b = worker(dir2, sharedCatalog({ claim: { sdk: 1, epoch: 0 } }), { sessionStore: partial });
        await expect(b.manager.getOrCreate(SID, {}, {})).rejects.toThrow(/written by Copilot SDK 2, but the session runs on SDK 1/);
        expect(b.log).toEqual([]);
        expect(readCopilotSdkMarker(join(dir2, SID))).toEqual({ sdk: 2, epoch: 0 });
    });

    it("never creates an SDK 2 session outside a fresh generation", async () => {
        const dir = stateDir();
        const store = {
            exists: async () => true,
            hydrate: async () => { savedState(dir); throw new Error("truncated archive"); },
            dehydrate: async () => {}, checkpoint: async () => {},
        };
        const a = worker(dir, sharedCatalog({ claim: { sdk: 2, epoch: 1 }, transcriptEpoch: 1 }), { sessionStore: store });
        await expect(a.manager.getOrCreate(SID, {}, {}), "a failed restore without a turn index")
            .rejects.toThrow(/created only at the start of a transcript generation/);
        expect(a.log).toEqual([]);
        expect(readCopilotSdkMarker(join(dir, SID)), "SDK 1 files a restore left are not labelled SDK 2").toBe(null);
    });

    it("removes the marker of a failed SDK 2 create that wrote nothing else", async () => {
        const dir = stateDir();
        const a = worker(dir, sharedCatalog(), { setting: "force" });
        const sdk2 = a.manager.clients.get("copilot-sdk-2\0");
        sdk2.createSession = async () => { throw new Error("runtime did not start"); };
        await expect(a.manager.getOrCreate(SID, {}, { turnIndex: 0 })).rejects.toThrow(/runtime did not start/);
        expect(existsSync(join(dir, SID))).toBe(false);
    });

    it("maps runtime model ids back to catalog names only for SDK 2 sessions", () => {
        const provider = { type: "openai", baseUrl: "https://example.invalid/v1" };
        byokSessionOptions(provider, "sdk1-only/model", undefined, 1);
        const sdk1Id = `pilotswarm/${byokSessionOptions(provider, "sdk1-only/model", undefined, 1).model}`;
        expect(catalogModelName(sdk1Id), "an SDK 1 session registers nothing").toBe(sdk1Id);
        const sdk2Id = `pilotswarm/${byokSessionOptions(provider, "sdk2/model").model}`;
        expect(catalogModelName(sdk2Id)).toBe("sdk2/model");
    });

    it("refuses unmarked state for an SDK 2 session", async () => {
        const dir = stateDir();
        savedState(dir);
        const a = worker(dir, sharedCatalog({ claim: { sdk: 2, epoch: 0 } }));
        await expect(a.turn(1)).rejects.toThrow(/written by Copilot SDK 1, but the session runs on SDK 2/);
        expect(a.log).toEqual([]);
    });

    it("does not resume local state of another generation", async () => {
        const dir = stateDir();
        savedState(dir, 2, 0);
        const a = worker(dir, sharedCatalog({ claim: { sdk: 2, epoch: 1 }, transcriptEpoch: 1 }));
        await expect(a.turn(4, { transcriptEpoch: 1 })).rejects.toThrow(/is for transcript generation 0, not 1/);
        expect(a.log).toEqual([]);
    });

    it("refuses a turn for a generation older than the claimed one", async () => {
        const a = worker(stateDir(), sharedCatalog({ claim: { sdk: 2, epoch: 3 } }), { setting: "force" });
        await expect(a.turn(4, { transcriptEpoch: 2 })).rejects.toThrow(/stale/);
        expect(a.log).toEqual([]);
    });

    it("reads back a claim whose answer was lost after it committed", async () => {
        const shared = sharedCatalog();
        shared.faults.claim = new Error("connection reset after commit");
        const a = worker(stateDir(), shared, { setting: "force" });
        await a.turn(0);
        expect(a.log).toEqual([["create", 2, SID]]);
    });

    it("fails the turn, creating nothing, when the claim cannot be confirmed", async () => {
        const unreadable = sharedCatalog();
        unreadable.catalog.claimSessionCopilotSdk = async () => { unreadable.faults.read = new Error("catalog down"); throw new Error("timeout"); };
        const a = worker(stateDir(), unreadable, { setting: "force" });
        await expect(a.turn(0)).rejects.toThrow(/could not be read back; retry the turn/);
        const unclaimed = sharedCatalog();
        unclaimed.catalog.claimSessionCopilotSdk = async () => { throw new Error("timeout"); };
        const b = worker(stateDir(), unclaimed, { setting: "force" });
        await expect(b.turn(0)).rejects.toThrow(/failed \(timeout\); retry the turn/);
        expect([...a.log, ...b.log]).toEqual([]);
    });

    it("never guesses when the catalog row cannot be read", async () => {
        const dir = stateDir();
        const shared = sharedCatalog({ claim: { sdk: 2, epoch: 0 } });
        shared.faults.read = new Error("catalog down");
        const a = worker(dir, shared, { setting: "off" });
        await expect(a.turn(2), "no local state to read the SDK from").rejects.toThrow(/could not be read from the session catalog/);
        expect(a.log).toEqual([]);
        savedState(dir, 2, 0);
        await a.turn(2);
        expect(a.log, "local state resumes on the SDK that wrote it").toEqual([["resume", 2, SID]]);
        // A new generation still claims; the winner, not the unreadable row, decides.
        await a.turn(3, { transcriptEpoch: 1, epochStart: true });
        expect(shared.row.claim).toEqual({ sdk: 1, epoch: 1 });
        expect(a.log.at(-1)).toEqual(["create", 1, SID]);
    });

    it("does not resume state that another SDK wrote", async () => {
        const dir = stateDir();
        savedState(dir, 2, 0);
        const a = worker(dir, sharedCatalog({ claim: { sdk: 1, epoch: 0 } }), { setting: "force" });
        await expect(a.turn(1)).rejects.toThrow(/written by Copilot SDK 2, but the session runs on SDK 1/);
        const dir2 = stateDir();
        savedState(dir2);
        const b = worker(dir2, sharedCatalog({ claim: { sdk: 2, epoch: 0 } }));
        await expect(b.turn(1)).rejects.toThrow(/written by Copilot SDK 1, but the session runs on SDK 2/);
        expect([...a.log, ...b.log]).toEqual([]);
    });

    it("resumes an unclaimed session from before the upgrade on SDK 1", async () => {
        const dir = stateDir();
        savedState(dir);
        const a = worker(dir, sharedCatalog(), { setting: "force" });
        await a.turn(5);
        expect(a.log).toEqual([["resume", 1, SID]]);
        expect(await a.manager.copilotSdkForSession(SID)).toBe(1);
    });

    it("gives one-shot work the SDK a resume would use", async () => {
        const shared = sharedCatalog({ claim: { sdk: 2, epoch: 1 }, transcriptEpoch: 1 });
        const a = worker(stateDir(), shared, { setting: "off" });
        expect(await a.manager.copilotSdkForSession(SID)).toBe(2);
        shared.row.transcriptEpoch = 2;
        expect(await a.manager.copilotSdkForSession(SID), "a generation made without a claim").toBe(1);
        shared.faults.read = new Error("catalog down");
        await expect(a.manager.copilotSdkForSession(SID)).rejects.toThrow(/catalog down/);
    });

    it("without a catalog keeps the SDK in the session's state, and refuses SDK 2 when a store could move it", async () => {
        const dir = stateDir();
        const a = worker(dir, null, { setting: "force" });
        await a.turn(0);
        expect(a.log).toEqual([["create", 2, SID]]);
        const b = worker(dir, null, { setting: "off" });
        await b.turn(1);
        expect(b.log).toEqual([["resume", 2, SID]]);
        expect(await b.manager.copilotSdkForSession(SID)).toBe(2);

        // A later generation restarts with no generation named: the marker's is taken.
        const later = stateDir();
        savedState(later, 2, 1);
        const c = worker(later, null, { setting: "off" });
        await c.turn(1);
        await c.manager.getOrCreate(SID, {}, {});
        await c.manager.dropWarmSession(SID);
        expect(c.log).toEqual([["resume", 2, SID], ["resume", 2, SID]]);
        await expect(c.turn(2, { transcriptEpoch: 2 }), "a named other generation is still refused")
            .rejects.toThrow(/is for transcript generation 1, not 2/);

        const store = { exists: async () => false, hydrate: async () => {}, dehydrate: async () => {}, checkpoint: async () => {} };
        const stored = worker(stateDir(), null, { setting: "force", sessionStore: store });
        await stored.manager.getOrCreate(SID, {}, { turnIndex: 0 });
        expect(stored.log).toEqual([["create", 1, SID]]);
    });
});
