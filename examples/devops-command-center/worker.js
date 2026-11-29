/**
 * DevOps Command Center — Legacy worker-module alias.
 *
 * Usage:
 *   PILOTSWARM_EXTENSION_MODULES=./examples/devops-command-center/worker.js \
 *   PLUGIN_DIRS=./examples/devops-command-center/plugin \
 *   PORTAL_MODE=local pilotswarm-web
 */
import { createDevopsTools } from "./tools.js";

export function register(worker) {
    const workerMarker = worker?.workerNodeId || process.env.WORKER_NODE_ID || "local";
    worker.registerTools(createDevopsTools({ workerMarker }));
}

export default {
    register,
    createTools: ({ workerNodeId }) => createDevopsTools({ workerMarker: workerNodeId }),
};
