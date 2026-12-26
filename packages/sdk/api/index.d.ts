/** Typed surface for pilotswarm-sdk/api (implementation is plain ESM JS). */

export declare const API_PREFIX: string;
export declare const API_VERSION: number;
export declare const WS_PATH: string;
export declare const WS_CLIENT_MESSAGES: string[];
export declare const WS_SERVER_MESSAGES: string[];
export declare const WEB_MODE_UNSUPPORTED: string;
/** Socket feature "canvas-comments": the client takes cm/ key changes as invalidations and never forwards them to a page. */
export declare const WS_FEATURE_CANVAS_COMMENTS: "canvas-comments";
/** The canvas KV key prefix reserved for canvas comments. */
export declare const CANVAS_COMMENT_KEY_PREFIX: "cm/";
/** The client message id prefix reserved for canvas comment sends ("cm:<slot>:<batch>"). */
export declare const CANVAS_COMMENT_QUEUE_ID_PREFIX: "cm:";
/** The first reserved canvas comment queue id in `ids`, or null. */
export declare function reservedClientMessageId(ids: unknown): string | null;
/** The INVALID_REQUEST (400) refusal for a message that names a reserved queue id. */
export declare function reservedClientMessageIdError(id: string): Error & { code: "INVALID_REQUEST"; status: 400 };
export declare const TEXT_ARTIFACT_MAX_BYTES: number;
export declare function artifactUri(sessionId: string, filename: string): string;
export declare function normalizeArtifactContentType(contentType?: string | null): string;
export declare function isBinaryArtifactContentType(contentType?: string | null): boolean;
export declare function isCompatibleDetectedArtifactType(declaredType: string, detectedType?: string | null): boolean;

export interface OperationParamSpec {
    in: "path" | "query" | "body";
    name?: string;
    type?: "string" | "number" | "boolean" | "json";
    /** A string query param that is an id: carried only as one string; any other value is carried as the empty string (invalid). */
    strict?: boolean;
}

export interface Operation {
    name: string;
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    params?: Record<string, OperationParamSpec>;
    summary: string;
}

export declare const OPERATIONS: Operation[];
export declare function getOperation(name: string): Operation | null;
export declare function buildOperationRequest(name: string, params?: Record<string, unknown>): {
    method: string;
    path: string;
    query: URLSearchParams;
    body: Record<string, unknown> | null;
};
export declare function coerceQueryValue(value: unknown, type?: string, options?: { strict?: boolean }): unknown;
export declare function artifactDownloadPath(sessionId: string, filename: string): string;
/** Path of the canvas comment route: POST, body CommentRequest, answer CommentResult. */
export declare function canvasCommentsPath(sessionId: string): string;

export declare class ApiError extends Error {
    code: string;
    status: number;
    candidates?: string[];
    /** Workspace files: a conflict's current etag; null when the file is gone. */
    etag?: string | null;
    /** Workspace files: a too-large file's size in bytes. */
    size?: number;
    constructor(message: string, opts?: { code?: string; status?: number; candidates?: string[]; etag?: string | null; size?: number });
}

export interface NonManagementOperationOwner {
    owner: string;
    file: string;
    className: string;
    method: string;
    reason: string;
}
export declare const NON_MANAGEMENT_OPERATION_OWNERS: Readonly<Record<string, NonManagementOperationOwner>>;
export declare const WEB_MODE_UNSUPPORTED_OPERATION_METHODS: Readonly<Record<string, {
    alternative: string;
    reason: string;
}>>;
export declare function operationRequiresManagementMethod(operationName: string): boolean;

export interface ApiClientOptions {
    apiUrl: string;
    getAccessToken?: () => Promise<string | null>;
    onUnauthorized?: () => void;
    onForbidden?: (message: string) => void;
    fetchImpl?: typeof fetch;
    WebSocketImpl?: unknown;
    /** Socket features to declare in a hello on every connection, e.g. ["canvas-comments"]. */
    socketFeatures?: string[];
}

/** Generic ephemeral topic delivery; never a durable replay event. */
export type LiveUpdate = {
    sessionId: string;
    topic: string;
    updatedAt?: string;
} & ({ kind: "snapshot" | "patch"; seq: number; data: Record<string, unknown> }
    | { kind: "signal"; seq?: number | null }
    /** `reconnecting`: the socket dropped and the client is reconnecting; the topic is subscribed again on its own. */
    | { kind: "unavailable"; reconnecting?: boolean });

export interface LiveStateRow {
    topic: string;
    seq: number;
    payload: Record<string, unknown>;
    updatedBy: string;
    updatedAt: string;
}

export declare class ApiClient {
    constructor(options: ApiClientOptions);
    apiUrl: string;
    call(name: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<any>;
    request(method: string, pathWithQuery: string, opts?: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }): Promise<any>;
    health(): Promise<any>;
    getAuthConfig(): Promise<any>;
    getAuthContext(): Promise<any>;
    getBootstrap(): Promise<any>;
    /** Socket features this client declares in its hello (empty: no hello). */
    socketFeatures: string[];
    /** Replace the declared features; an open connection says hello again when the list is not empty. */
    setSocketFeatures(features: string[]): void;
    /**
     * One canvas comment operation. Answers the server's CommentResult, a structured refusal
     * included; throws ApiError for 401 and for an answer that is not a CommentResult.
     */
    canvasComments(sessionId: string, request: Record<string, unknown>): Promise<{ ok: boolean; code?: string; error?: string; [key: string]: unknown }>;
    downloadArtifactResponse(sessionId: string, filename: string): Promise<Response>;
    downloadAgentPackageResponse(name: string, options?: {
        semver?: string;
        scope?: string;
        ownerProvider?: string;
        ownerSubject?: string;
    }): Promise<Response>;
    start(): Promise<void>;
    stop(): Promise<void>;
    subscribeSession(sessionId: string, handler: (event: unknown) => void, onResubscribe?: () => void): () => void;
    subscribeLive(sessionId: string, topic: string, handler: (update: LiveUpdate) => void): () => void;
    subscribeLogs(handler: (entry: unknown) => void): () => void;
}

export interface HttpApiTransportHost {
    saveArtifactDownload?: (transport: HttpApiTransport, sessionId: string, filename: string) => Promise<unknown>;
    uploadArtifactFromPath?: (transport: HttpApiTransport, sessionId: string, filePath: string) => Promise<unknown>;
    openPathInDefaultApp?: (targetPath: string) => Promise<unknown>;
    openUrlInDefaultBrowser?: (targetUrl: string) => Promise<unknown>;
    artifactExportDirectory?: string;
}

export interface HttpApiTransportOptions extends ApiClientOptions {
    api?: ApiClient;
    host?: HttpApiTransportHost;
}

export { AdminScope, ADMIN_SCOPE_POLICY_VERSION, ADMIN_SCOPES, loadAdminScope, validateAdminScope, adminCanAccessResource, adminCapabilities } from "./src/admin-scope.js";
export {
    CANVAS_SLOT_MAX,
    CANVAS_SLOT_RANGE,
    CANVAS_SLOT_ERROR,
    CANVAS_EVENT_WINDOW,
    CANVAS_KEY_SUFFIX,
    isCanvasSlot,
    normalizeCanvasSlot,
    canvasArtifactFilename,
    RESERVED_CANVAS_ARTIFACT_PATTERN,
    isReservedCanvasArtifact,
} from "./src/canvas-slots.js";
export * from "./src/admin-diagnostics.js";

export declare class HttpApiTransport {
    constructor(options: HttpApiTransportOptions);
    api: ApiClient;
    bootstrap: any;
    start(): Promise<void>;
    stop(): Promise<void>;
    getLive(sessionId: string, topics?: string[]): Promise<LiveStateRow[]>;
    /** The session's artifact changes (`{ [filename]: sha256 }`) from the "artifacts" live topic, while subscribed. */
    subscribeArtifactUpdates(
        sessionId: string,
        handler: (update: { sessionId: string; kind: "snapshot" | "patch" | "unavailable"; seq: number; updatedAt?: string; data: Record<string, string | null> | null }) => void,
    ): () => void;
    /**
     * Workflow support the server advertised in its bootstrap (design 04, D11), or null from a server that advertises none
     * (no field, or null); a `workflows` that is not an object rejects WORKFLOW_CAPABILITIES_MALFORMED.
     */
    getWorkflowCapabilities(): Promise<Record<string, unknown> | null>;
    /** The server's canvas comment advert (bootstrap field `canvasComments`); false without it. */
    getCanvasCommentsFeature(): Promise<{ available: boolean }>;
    canvasComments(sessionId: string, request: Record<string, unknown>): Promise<{ ok: boolean; code?: string; error?: string; [key: string]: unknown }>;
    [method: string]: any;
}

// ── Workflow re-run skew guard (src/workflow-rerun-guard.js; Phase 3 I7 M1) ──
/** Whether this call sends a re-run: startSessionWorkflowDefinition with rerunFrom, or readWorkflow with rerunPlan (not null). */
export declare function sendsWorkflowRerun(name: string, params?: Record<string, unknown> | null): boolean;
/** Resolves when the advert `readCapabilities()` returns says rerun: true; otherwise (or when it fails) rejects 501 WORKFLOW_API_UNAVAILABLE. */
export declare function requireWorkflowRerun(readCapabilities: () => unknown): Promise<void>;

// ── Session-tree access predicate (src/session-authz.js) ──────────
// Pure; shared by the portal runtime and the worker's agent tools so the
// "may this principal touch this session?" answer has ONE implementation.

export interface SessionAccessSnapshot {
    rootSessionId: string;
    isSystem: boolean;
    visibility: "private" | "shared_read" | "shared_write";
    owner: { displayName?: string | null; email?: string | null; subject?: string | null } | null;
    viewerIsOwner: boolean;
    viewerShareAccess: "read" | "write" | null;
}

export interface SessionAccessDecision {
    allowed: boolean;
    /** Report NOT_FOUND rather than FORBIDDEN: an admitted caller must not be able to probe which session ids exist. */
    notFound?: boolean;
    reason?: string;
    /** An admin reached something a plain user in the same position could not see. Audit it. */
    breakGlass?: boolean;
}

export type SessionAccessClass =
    | "session:read" | "session:write" | "session:manage" | "session:destroy" | "session:share";

export declare const SESSION_VISIBILITY_VALUES: readonly string[];
export declare function normalizeVisibility(value: unknown, fallback: string): string;
export declare function systemSessionsReadable(env?: Record<string, string | undefined>): boolean;
export declare function relationFor(snapshot: SessionAccessSnapshot | null, opts?: { isAdmin?: boolean; adminScope?: import("./src/admin-scope.js").AdminScope }): "owner" | "admin" | "collaborator";
export declare function evaluateSessionAccess(
    accessClass: SessionAccessClass,
    snapshot: SessionAccessSnapshot | null,
    opts?: { isAdmin?: boolean; systemReadable?: boolean; adminScope?: import("./src/admin-scope.js").AdminScope },
): SessionAccessDecision;
/** Artifacts only a session's owner (session:manage) may read or write: a Workflow agent's base instructions (review SF-3). */
export declare const OWNER_ONLY_ARTIFACT_PATTERN: RegExp;
/** Whether `filename` (its last path part, trimmed, any letter case) names an owner-only artifact. */
export declare function isOwnerOnlyArtifact(filename: unknown): boolean;

/** Archive reads are owner-or-admin ONLY — never a share. See proposal §15 A3. */
export declare function evaluateArchiveAccess(
    snapshot: SessionAccessSnapshot | null,
    opts?: { isAdmin?: boolean; adminScope?: import("./src/admin-scope.js").AdminScope },
): SessionAccessDecision;
