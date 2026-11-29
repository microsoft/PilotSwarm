/**
 * DevOps Command Center — Worker Module
 *
 * Registers mock DevOps tools for the DevOps Command Center agents.
 * Load this module from a PilotSwarmWorker process or extension hook.
 * It exports the custom tools so the embedded workers can use them.
 *
 * Usage:
 *   PILOTSWARM_EXTENSION_MODULES=./worker-module.js PLUGIN_DIRS=./plugin pilotswarm-web
 */

import { createDevopsTools } from "./tools.js";

export default {
    createTools: ({ workerNodeId }) => createDevopsTools({ workerMarker: workerNodeId }),
};
