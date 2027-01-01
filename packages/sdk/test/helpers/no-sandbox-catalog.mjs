/** The sandbox half of a fake session catalog in which every session runs on the worker. Spread it into the fake. */
const binding = (sessionId) => ({ sessionId, kind: "null", sandboxId: null, membershipState: "active", selection: { kind: "null" } });

export const NO_SANDBOX = {
    getSessionSandboxBinding: async (id) => binding(id),
    requireSessionSandboxBinding: async (id) => binding(id),
    resolveEffectiveToolsSandboxSelection: async ({ explicit } = {}) => explicit ?? { kind: "null" },
};

/** The identity half of a fake session catalog in which every session has the deployment's default identity. */
export const DEFAULT_IDENTITY = {
    getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }),
};
