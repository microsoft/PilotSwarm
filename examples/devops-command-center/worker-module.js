/**
 * DevOps Command Center — Worker Extension Module
 *
 * Registers mock DevOps tools for the DevOps Command Center agents.
 * Load via PILOTSWARM_EXTENSION_MODULES when running pilotswarm-web or a
 * PilotSwarmWorker process.
 *
 * Usage:
 *   PILOTSWARM_EXTENSION_MODULES=./examples/devops-command-center/worker-module.js \
 *   PLUGIN_DIRS=./examples/devops-command-center/plugin \
 *   PORTAL_MODE=local pilotswarm-web
 */

import { createDevopsTools } from "./tools.js";

export function register(worker, context) {
    const workerMarker = context?.workerNodeId || undefined;
    worker.registerTools(createDevopsTools(workerMarker ? { workerMarker } : undefined));
}

export default {
    register,
    createTools: ({ workerNodeId }) => createDevopsTools({ workerMarker: workerNodeId }),
};
