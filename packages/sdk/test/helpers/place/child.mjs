/**
 * The place pass in a Worker process that a test forks. setup.mjs gives it to Node with --import. Its sandboxes stay when it
 * ends, because the next Worker of the session needs them. A module whose sandboxes outlive this process removes them itself.
 */
import { appendFileSync } from "node:fs";

// Other processes that a test forks stay as they are.
if (process.env.PS_TEST_PLACE && process.argv[1]?.endsWith("/test/helpers/worker-process.js")) {
    const sdk = await import("../../../dist/index.js");
    const { adapt, provider } = await import("./place.mjs");
    for (const name of ["PgSessionCatalog", "PilotSwarmWorker", "PilotSwarmClient", "PilotSwarmManagementClient"]) adapt(name, sdk[name]);
    const report = process.env.PS_TEST_PLACE_REPORT;
    const { acquire } = provider;
    provider.acquire = function acquireAndReport(request) {
        if (report) appendFileSync(report, `${JSON.stringify({ workerProcess: process.pid, test: process.env.PS_TEST_PLACE_TEST, sandbox: request?.binding?.allocationId, intent: request?.intent ?? "invoke" })}\n`);
        return acquire.call(this, request);
    };
}
