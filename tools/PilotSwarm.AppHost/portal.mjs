import { shutdownTelemetry } from "pilotswarm-sdk/telemetry";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { startServer } from "../../packages/app/web/server.js";
import { exitOnSignals } from "../../packages/app/web/api/shutdown.js";

const startup = trace.getTracer("pilotswarm-local").startSpan("portal.listen");
try {
    const server = await startServer({ shutdownTelemetry });
    exitOnSignals(server.stopPortal);
} catch (error) {
    startup.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
} finally {
    startup.end();
}
