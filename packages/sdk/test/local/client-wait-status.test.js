import { describe, expect, it } from "vitest";
import { PilotSwarmClient } from "../../src/client.js";
import { WebPilotSwarmSession } from "../../src/web/web-client.ts";
import { assertEqual } from "../helpers/assertions.js";

describe("PilotSwarmClient wait status handling", () => {
    it("syncs response cursors before fire-and-forget send", async () => {
        const calls = [];
        const fake = {
            _syncTurnCursors: async (orchestrationId) => calls.push(["sync", orchestrationId]),
            _ensureOrchestrationAndSend: async (sessionId, prompt) => {
                calls.push(["enqueue", sessionId, prompt]);
                return `session-${sessionId}`;
            },
        };

        const orchestrationId = await PilotSwarmClient.prototype._startTurn.call(fake, "fresh", "next");
        assertEqual(orchestrationId, "session-fresh", "returns the new orchestration id");
        assertEqual(JSON.stringify(calls), JSON.stringify([
            ["sync", "session-fresh"],
            ["enqueue", "fresh", "next"],
        ]), "cursor snapshot happens before enqueue");
    });

    it("raises a durable latest-response error instead of waiting for timeout", async () => {
        const client = new PilotSwarmClient({});
        client.duroxideClient = {
            waitForStatusChange: async () => ({
                status: "Running",
                customStatusVersion: 1,
                customStatus: JSON.stringify({
                    status: "error",
                    iteration: 0,
                    responseVersion: 1,
                    error: "Bad credentials — update the key in Admin",
                }),
            }),
            getValue: async () => JSON.stringify({
                schemaVersion: 1,
                version: 1,
                emittedAt: 1,
                iteration: 0,
                type: "error",
                content: "Bad credentials — update the key in Admin",
            }),
        };

        await expect(client._waitForTurnResult_external(
            "session-auth-error",
            "auth-error",
            undefined,
            1_000,
        )).rejects.toThrow("Bad credentials");
    });

    it("raises a web durable error response instead of waiting for timeout", async () => {
        const api = {
            call: async (method) => {
                if (method === "getSessionStatus") {
                    return { customStatusVersion: 0, customStatus: { iteration: 0, responseVersion: 0, status: "idle" } };
                }
                if (method === "sendMessage") return {};
                if (method === "waitForStatusChange") {
                    return {
                        customStatusVersion: 1,
                        customStatus: { iteration: 0, responseVersion: 1, status: "error" },
                        orchestrationStatus: "Running",
                    };
                }
                if (method === "getLatestResponse") {
                    return { type: "error", content: "Bad credentials — update the key in Admin", version: 1 };
                }
                throw new Error(`Unexpected API method: ${method}`);
            },
        };
        const session = new WebPilotSwarmSession("web-auth-error", api);

        await expect(session.sendAndWait("hi", 1_000)).rejects.toThrow("Bad credentials");
    });

    it("refreshes direct-client cursors before sendAndWait on a reused handle", async () => {
        const client = new PilotSwarmClient({});
        client.duroxideClient = {
            getStatus: async () => ({
                customStatusVersion: 9,
                customStatus: JSON.stringify({ iteration: 4, responseVersion: 4, status: "idle" }),
            }),
        };
        client._ensureOrchestrationAndSend = async () => {
            assertEqual(client.lastSeenStatusVersion.get("session-reused"), 9, "status cursor should refresh before enqueue");
            assertEqual(client.lastSeenIteration.get("session-reused"), 4, "iteration cursor should refresh before enqueue");
            assertEqual(client.lastSeenResponseVersion.get("session-reused"), 4, "response cursor should refresh before enqueue");
            return "session-reused";
        };
        client._waitForTurnResult = async () => "second response";

        const response = await client._startAndWait("reused", "second prompt", undefined, 1_000);
        assertEqual(response, "second response", "sendAndWait should wait from refreshed cursors");
    });

    function replyRace(finalVersion, onRead, previousVersion = 3) {
        const snapshots = [
            { status: "running", responseVersion: 2 },
            { status: "idle", responseVersion: finalVersion },
        ];
        const reads = [];
        let sent = false;
        const api = {
            async call(method) {
                if (method === "getSessionStatus") {
                    // A pre-send status read can still lag behind the previous reply.
                    const version = sent ? previousVersion : 1;
                    return { customStatusVersion: 10, customStatus: { status: "idle", responseVersion: version } };
                }
                if (method === "sendMessage") {
                    sent = true;
                    return {};
                }
                if (method === "waitForStatusChange") {
                    const customStatus = snapshots.shift();
                    if (!customStatus) throw Object.assign(new Error("polled past idle"), { status: 400 });
                    return { customStatusVersion: 2 - snapshots.length, customStatus, orchestrationStatus: "Running" };
                }
                if (method === "getLatestResponse") {
                    // The response has advanced since the running snapshot was taken.
                    const version = (await onRead?.()) ?? 3 + reads.length;
                    reads.push(version);
                    return { type: "completed", version, content: `reply ${version}` };
                }
                throw new Error(`Unexpected API method: ${method}`);
            },
        };
        const session = new WebPilotSwarmSession("web-race", api);
        return { session, reads, snapshots };
    }

    it.each(["running", "idle"])("ignores a cancelled fetch after a %s snapshot", async (status) => {
        const controller = new AbortController();
        const { session, snapshots } = replyRace(4, () => controller.abort());
        snapshots[0].status = status;
        const seen = [];
        const wait = session.sendAndWait("next", 1_000, (text) => seen.push(text), { signal: controller.signal });
        await expect(wait).rejects.toMatchObject({ name: "AbortError" });
        expect(seen).toEqual([]);
        await expect(session.wait(1_000)).resolves.toBe("reply 4");
    });

    it.each([[3, 3], [3, 4], [1, 3], [1, 4]])("isolates a new prompt after status %i and a cancelled read of %i", async (previousVersion, lateVersion) => {
        const started = Promise.withResolvers();
        const held = Promise.withResolvers();
        const controller = new AbortController();
        const { session, snapshots } = replyRace(3, async () => {
            started.resolve();
            await held.promise;
            return snapshots.length ? lateVersion : 4;
        }, previousVersion);
        snapshots.push({ status: "idle", responseVersion: 4 });
        const wait = session.sendAndWait("first", 1_000, undefined, { signal: controller.signal });
        await started.promise;
        controller.abort();
        await session.send("second");
        held.resolve();
        await expect(wait).rejects.toMatchObject({ name: "AbortError" });
        await expect(session.wait(1_000)).resolves.toBe("reply 4");
    });

    it.each([3, 4])("resumes an interrupted wait when idle reports version %i", async (finalVersion) => {
        const { session, reads } = replyRace(finalVersion);
        const controller = new AbortController();
        const wait = session.sendAndWait("next", 1_000, () => controller.abort(), { signal: controller.signal });
        await expect(wait).rejects.toMatchObject({ name: "AbortError" });
        await expect(session.wait(1_000)).resolves.toBe(`reply ${finalVersion}`);
        expect(reads).toEqual(finalVersion === 3 ? [3] : [3, 4]);
    });

    it("drops the interrupted turn's reply when a new prompt is sent", async () => {
        const { session, reads, snapshots } = replyRace(3);
        snapshots.push({ status: "idle", responseVersion: 4 });
        const controller = new AbortController();
        const wait = session.sendAndWait("first", 1_000, () => controller.abort(), { signal: controller.signal });
        await expect(wait).rejects.toMatchObject({ name: "AbortError" });
        await session.send("second");
        await expect(session.wait(1_000)).resolves.toBe("reply 4");
        expect(reads).toEqual([3, 4]);
    });

    it.each([3, 4])("keeps a fetched reply until idle reports version %i", async (finalVersion) => {
        const { session, reads } = replyRace(finalVersion);
        const seen = [];
        const reply = await session.sendAndWait("next", 1_000, (text) => seen.push(text));
        expect(reply).toBe(`reply ${finalVersion}`);
        expect(reads).toEqual(finalVersion === 3 ? [3] : [3, 4]);
        expect(seen).toEqual(reads.map((version) => `reply ${version}`));
    });

    it("refreshes web-client cursors after an unobserved fire-and-forget response", async () => {
        let completedResponses = 0;
        const statusSnapshots = [
            { customStatusVersion: 0, customStatus: { iteration: 0, responseVersion: 0, status: "idle" } },
            { customStatusVersion: 3, customStatus: { iteration: 1, responseVersion: 1, status: "idle" } },
        ];
        const api = {
            call: async (method, params) => {
                if (method === "getSessionStatus") return statusSnapshots.shift();
                if (method === "sendMessage") return {};
                if (method === "waitForStatusChange") {
                    assertEqual(params.afterVersion, 3, "second wait must start after the first completed turn");
                    return {
                        customStatusVersion: 4,
                        customStatus: { iteration: 2, responseVersion: 2, status: "idle" },
                        orchestrationStatus: "Running",
                    };
                }
                if (method === "getLatestResponse") {
                    completedResponses += 1;
                    return { type: "completed", content: "second response", version: 2 };
                }
                throw new Error(`Unexpected API method: ${method}`);
            },
        };
        const session = new WebPilotSwarmSession("web-reused", api);

        await session.send("first prompt");
        const response = await session.sendAndWait("second prompt", 1_000);

        assertEqual(response, "second response", "web sendAndWait should return the second response");
        assertEqual(completedResponses, 1, "only the post-refresh response should be read");
    });

    it("resets a stale status cursor when fallback getStatus observes a lower version", async () => {
        const client = new PilotSwarmClient({});
        const observedVersions = [];
        client.lastSeenStatusVersion.set("session-reset", 20);
        client.lastSeenIteration.set("session-reset", 1);
        client.lastSeenResponseVersion.set("session-reset", 1);
        client.duroxideClient = {
            waitForStatusChange: async (_orchestrationId, afterVersion) => {
                observedVersions.push(afterVersion);
                if (afterVersion === 0) {
                    return {
                        status: "Running",
                        customStatusVersion: 2,
                        customStatus: JSON.stringify({
                            status: "idle",
                            iteration: 2,
                            responseVersion: 2,
                        }),
                    };
                }
                return {
                    status: "Running",
                    customStatusVersion: afterVersion,
                    customStatus: JSON.stringify({
                        status: "running",
                        iteration: 1,
                        responseVersion: 1,
                    }),
                };
            },
            getStatus: async () => ({
                status: "Running",
                customStatusVersion: 1,
                customStatus: JSON.stringify({
                    status: "running",
                    iteration: 1,
                    responseVersion: 1,
                }),
            }),
            getValue: async () => JSON.stringify({
                type: "completed",
                content: "Recovered after status reset",
                version: 2,
            }),
        };

        const response = await client._waitForTurnResult_external(
            "session-reset",
            "reset",
            undefined,
            2_000,
        );

        assertEqual(response, "Recovered after status reset", "wait should recover after observing a lower status version");
        assertEqual(observedVersions.includes(0), true, "wait should retry from version 0 after the fallback detects a reset");
    });
});
