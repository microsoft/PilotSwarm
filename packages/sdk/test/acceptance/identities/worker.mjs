// The made-up deployment's worker process.
import { defineTool, PilotSwarmWorker } from "pilotswarm-sdk";
import { declareTools } from "./deployment.mjs";

declareTools();
const tool = (name) => defineTool(name, { description: name, parameters: { type: "object", properties: {} },
    handler: async (_args, call) => `${name} caller=${call.callerIdentityId} runAs=${call.runAsIdentityId}` });
const worker = new PilotSwarmWorker({
    store: process.env.DATABASE_URL,
    sessionStateDir: process.env.SESSION_STATE_DIR,
    workerNodeId: "house-1",
    modelProvidersPath: process.env.PS_MODEL_PROVIDERS_PATH,
    pluginDirs: [process.env.PLUGIN_DIRS],
    ...(process.env.DEPLOYMENT === "none" ? {} : { toolScopeOverrides: { store_fact: process.env.DEPLOYMENT === "without-robot" ? [] : ["robot"], web_fetch: [] } }),
});
worker.registerTools(["as_caller", "as_house", "switched_off"].map(tool));
await worker.start();
console.log("WORKER READY");
process.on("SIGTERM", async () => { await worker.gracefulShutdown(); process.exit(0); });
