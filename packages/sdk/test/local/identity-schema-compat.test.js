import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { useSuiteEnv } from "../helpers/local-env.js";

const getEnv = useSuiteEnv(import.meta.url);
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const OWNER = { provider: "compat", subject: "alice" };
const SCHEMA_ENV = ["PILOTSWARM_CMS_SCHEMA", "PILOTSWARM_DUROXIDE_SCHEMA", FLAG];
let savedEnv;

beforeEach(() => {
    savedEnv = Object.fromEntries(SCHEMA_ENV.map((key) => [key, process.env[key]]));
});

afterEach(() => {
    for (const key of SCHEMA_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
});

describe("identity schema compatibility", () => {
    it("attests a fresh 0105 session as managed through the stock host and portal", async () => {
        const env = getEnv();
        delete process.env[FLAG];
        process.env.PILOTSWARM_CMS_SCHEMA = env.cmsSchema;
        process.env.PILOTSWARM_DUROXIDE_SCHEMA = env.duroxideSchema;
        const transport = new NodeSdkTransport({ store: env.store, mode: "remote" });
        const runtime = new PortalRuntime({ store: env.store, mode: "local" });
        runtime.start = async () => {};
        runtime.authz = { ...runtime.authz, enforce: false };
        runtime.transport = transport;

        try {
            await transport.start();
            const sessionId = randomUUID();
            await transport.mgmt._catalog.createSession(sessionId, { owner: OWNER });
            const auth = { principal: OWNER, authorization: { role: "user" } };

            await expect(runtime.call("getSessionEvents", { sessionId }, auth)).resolves.toEqual([]);
            await expect(transport.getSessionAccess(sessionId, OWNER)).resolves.toMatchObject({
                rootSessionId: sessionId,
                identityMode: "managed",
                identityOwner: null,
                viewerIsIdentityOwner: false,
            });
        } finally {
            await transport.stop();
        }
    }, 120_000);
});
