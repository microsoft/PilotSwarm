/**
 * DevOps Command Center — Legacy worker-module alias.
 *
 * Usage:
 *   PILOTSWARM_EXTENSION_MODULES=./worker.js PLUGIN_DIRS=./plugin pilotswarm-web
 */
import { createDevopsTools } from "./tools.js";

export default {
    createTools: ({ workerNodeId }) => createDevopsTools({ workerMarker: workerNodeId }),
};
