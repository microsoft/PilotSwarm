/**
 * Trusted startup registry and server-side execution chokepoint for host
 * AdminContribution extensions.
 *
 * PilotSwarm stays provider-neutral: host-specific Admin views (such as
 * host destinations) are supplied strictly at trusted process startup via
 * ToolsSandboxHostExtensions. Sessions, agents, canvases, and runtime RPCs can
 * never register or alter them.
 */
import _Ajv from "ajv";
import { OPERATIONS, type Operation } from "../api/index.js";
import { COPILOT_NATIVE_TOOL_NAMES, reservedPlatformToolNames } from "./reserved-tool-names.js";
import {
    ToolsSandboxError,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    isValidToolsSandboxIdentifier,
    type AdminContribution,
    type AdminContributionAction,
    type AdminContributionColumn,
    type AdminContributionField,
    type AdminContributionOperation,
    type AdminContributionPrincipal,
    type AdminContributionTable,
    type AdminContributionView,
} from "./tools-sandbox.js";

const AjvCtor: any = (_Ajv as any).default ?? _Ajv;

const CONTRIBUTION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OPERATION_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
const SAFE_OP_PATH_RE = /^\/(?:(?:[A-Za-z0-9._-]+|:[A-Za-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9._-]+|:[A-Za-z][A-Za-z0-9_]*))*)?$/;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_FIELD_KINDS = new Set(["text", "number", "boolean", "select"]);
const ALLOWED_COLUMN_KINDS = new Set(["text", "badge", "timestamp", "count"]);
const ALLOWED_ACTION_SCOPES = new Set(["section", "row"]);
const ALLOWED_VIEW_KEYS = new Set(["sectionId", "parentSection", "title", "tables", "actions"]);
const ALLOWED_TABLE_KEYS = new Set(["id", "title", "listOperation", "rowKey", "columns", "rowActions"]);
const ALLOWED_COLUMN_KEYS = new Set(["key", "label", "kind"]);
const ALLOWED_ACTION_KEYS = new Set(["id", "label", "operation", "scope", "confirmMessage", "fields"]);
const ALLOWED_FIELD_KEYS = new Set(["key", "label", "kind", "required", "optionsFromOperation"]);
const RESERVED_CONTRIBUTION_IDS = new Set(["invoke"]);
const ADMIN_HANDLER_TIMEOUT_MS = 30_000;

/** Built-in agent control and MCP tool names that host AdminContribution operations may never shadow. */
export const RESERVED_CLIENT_TOOL_NAMES = Object.freeze([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle",
    "spawn_agent", "message_agent", "check_agents", "wait_for_agents", "complete_agent",
    "cancel_agent", "stop_agent_turn", "delete_agent", "ps_list_agents", "list_available_models",
    "set_session_model", "regenerate_context", "regenerate_agent", "send_session_message",
    "reply_session_message", "show_artifact", "draw_canvas", "update_canvas", "read_canvas",
    "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app", "load_skill",
    "write_artifact", "read_artifact", "list_artifacts", "get_session_workspace",
    "set_session_workspace", "retry_session_workspace",
    "create_session", "send_message", "send_and_wait", "send_answer", "abort_session",
    "rename_session", "delete_session", "list_sessions", "get_session_detail",
    "get_session_events", "get_session_access", "set_session_visibility", "grant_session_share",
    "revoke_session_share", "list_session_shares", "list_known_users", "list_authz_audit",
    "get_capabilities", "stop_turn", "steer_session_turn", "complete_session",
    "cancel_pending_messages", "list_session_groups", "manage_session_group",
    "get_session_metrics", "get_session_tree_stats", "get_fleet_overview", "list_child_outcomes",
    "get_execution_history", "list_agents", "get_agent_tree", "list_registered_agents",
    "debug_session", "get_system_status", "restart_system_session", "facts_admin",
    "search_facts", "similar_facts", "embedder_status", "start_embedder", "stop_embedder",
    "list_graph_namespaces", "get_graph_namespace", "upsert_graph_namespace", "delete_graph_namespace",
    "get_artifact", "upload_artifact", "copy_artifact", "pin_artifact", "delete_artifact",
    "send_session_event", "export_execution_history", "list_creatable_workflows",
    "create_session_for_workflow", "read_workflow_skill", "dump_session",
    "adopt_legacy_system_github_key", "get_provider_defaults", "manage_provider",
    "manage_system_session_model", "provider_hold", "push_agent_package",
    "send_command", "set_provider_default", "switch_model",
    "get_agent_package", "get_agent_package_file", "delete_agent_package",
    "grant_agent_package_editor", "revoke_agent_package_editor", "list_agent_package_editors",
    "republish_agent_package_version", "set_agent_package_scope", "list_workers",
    "get_session_signals", "list_webhook_templates", "manage_webhook_binding",
    "manage_webhook_connector", "manage_webhook_template",
] as const);

/**
 * Assert that no startup-registered AdminContribution operation collides with a
 * surface's live registered tool names (single startup check for MCP/agent hosts).
 */
export function assertAdminContributionsNoCollisions(
    contributions: readonly SerializableAdminContribution[],
    registeredToolNames: Iterable<string>,
): void {
    const reserved = new Set<string>();
    for (const name of registeredToolNames) {
        reserved.add(normalizeAdminOperationKey(name));
    }
    for (const contribution of contributions) {
        for (const op of contribution.operations) {
            const norm = normalizeAdminOperationKey(op.name);
            if (reserved.has(norm)) {
                throw invalidAdminInput(
                    `AdminContribution "${contribution.id}" operation "${op.name}" conflicts with registered tool "${norm}".`,
                );
            }
        }
    }
}

export const ADMIN_EXTENSIONS_PATH_PREFIX = "/admin/extensions";

export interface SerializableAdminContributionOperation {
    readonly name: string;
    readonly method: Operation["method"];
    readonly path: string;
    readonly fullPath: string;
    readonly params?: Operation["params"];
    readonly summary: string;
    readonly access: "fleet:admin";
    readonly inputSchema: Readonly<Record<string, unknown>>;
    readonly outputSchema: Readonly<Record<string, unknown>>;
    readonly mutates: boolean;
}

export interface SerializableAdminContribution {
    readonly id: string;
    readonly view: AdminContributionView;
    readonly operations: readonly SerializableAdminContributionOperation[];
}

export interface AdminContributionRouteBinding {
    readonly contributionId: string;
    readonly subPath: string;
    readonly operation: SerializableAdminContributionOperation;
}

interface CompiledAdminOperation {
    readonly contributionId: string;
    readonly operation: AdminContributionOperation;
    readonly serializable: SerializableAdminContributionOperation;
    readonly validateInput: (value: unknown) => boolean;
    readonly describeInputError: () => string;
    readonly validateOutput: (value: unknown) => boolean;
    readonly describeOutputError: () => string;
}

function invalidAdminInput(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message });
}

function forbiddenAdmin(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "FORBIDDEN", retryable: false, message });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Normalize an operation name to lower snake_case so collisions across
 * camelCase and snake_case (e.g. `listTargets` vs `list_targets`) are
 * detected at startup before any MCP/agent/CLI adapter maps them.
 */
export function normalizeAdminOperationKey(name: string): string {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .replace(/-/g, "_")
        .toLowerCase();
}

/**
 * Deeply verify a declarative view contains only plain JSON data (no
 * functions, symbols, scripts, or prototype tricks) and return a frozen clone.
 */
function assertDeclarativeJsonValue(value: unknown, pathLabel: string): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw invalidAdminInput(`AdminContribution view contains non-finite number at ${pathLabel}.`);
        }
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(value.map((item, idx) => assertDeclarativeJsonValue(item, `${pathLabel}[${idx}]`)));
    }
    if (isPlainObject(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (v === undefined) continue;
            if (k === "script" || k === "html" || k === "render" || k === "component" || k === "onClick") {
                throw invalidAdminInput(`AdminContribution view cannot include script/code field "${k}" at ${pathLabel}.`);
            }
            out[k] = assertDeclarativeJsonValue(v, `${pathLabel}.${k}`);
        }
        return Object.freeze(out);
    }
    throw invalidAdminInput(`AdminContribution view contains non-declarative value (${typeof value}) at ${pathLabel}.`);
}

function enforceNoAdditionalProperties(schema: Record<string, unknown>): Record<string, unknown> {
    const clone: Record<string, unknown> = { ...schema };
    if (clone.type === "object" && clone.additionalProperties === undefined) {
        clone.additionalProperties = false;
    }
    if (isPlainObject(clone.properties)) {
        const nextProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(clone.properties)) {
            nextProps[k] = isPlainObject(v) ? enforceNoAdditionalProperties(v) : v;
        }
        clone.properties = nextProps;
    }
    if (isPlainObject(clone.items)) {
        clone.items = enforceNoAdditionalProperties(clone.items);
    }
    return clone;
}

function assertAllowedOwnKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
    for (const key of Reflect.ownKeys(obj)) {
        if (typeof key !== "string") {
            throw invalidAdminInput(`${label} must not contain symbol properties.`);
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc?.enumerable) {
            throw invalidAdminInput(`${label} must not contain non-enumerable property "${key}".`);
        }
        if (!allowed.has(key)) {
            throw invalidAdminInput(`${label} contains unsupported field "${key}".`);
        }
    }
}

function validateViewStructure(
    contributionId: string,
    view: AdminContributionView,
    opsByName: Map<string, AdminContributionOperation>,
): AdminContributionView {
    if (!isPlainObject(view)) {
        throw invalidAdminInput(`AdminContribution "${contributionId}" view must be a plain object.`);
    }
    assertAllowedOwnKeys(view as unknown as Record<string, unknown>, ALLOWED_VIEW_KEYS, `AdminContribution "${contributionId}" view`);
    if (!isValidToolsSandboxIdentifier(view.sectionId)) {
        throw invalidAdminInput(`AdminContribution "${contributionId}" view.sectionId must be a non-empty string.`);
    }
    if (view.parentSection !== "sandboxes") {
        throw invalidAdminInput(`AdminContribution "${contributionId}" view.parentSection must be "sandboxes".`);
    }
    if (typeof view.title !== "string" || view.title.trim().length === 0) {
        throw invalidAdminInput(`AdminContribution "${contributionId}" view.title must be a non-empty string.`);
    }
    if (!Array.isArray(view.tables) || !Array.isArray(view.actions)) {
        throw invalidAdminInput(`AdminContribution "${contributionId}" view must provide tables and actions arrays.`);
    }

    const actionsById = new Map<string, AdminContributionAction>();
    for (const rawAction of view.actions) {
        if (!isPlainObject(rawAction)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" contains an invalid action definition.`);
        }
        assertAllowedOwnKeys(rawAction, ALLOWED_ACTION_KEYS, `AdminContribution "${contributionId}" action`);
        const action = rawAction as unknown as AdminContributionAction;
        if (!isValidToolsSandboxIdentifier(action.id)
            || typeof action.label !== "string" || !action.label.trim()
            || !isValidToolsSandboxIdentifier(action.operation)
            || !ALLOWED_ACTION_SCOPES.has(action.scope)
            || (action.confirmMessage !== undefined && typeof action.confirmMessage !== "string")
            || !Array.isArray(action.fields)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" contains an invalid action definition.`);
        }
        if (actionsById.has(action.id)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" has duplicate action id "${action.id}".`);
        }
        if (!opsByName.has(action.operation)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" action "${action.id}" references undeclared operation "${action.operation}".`);
        }
        for (const rawField of action.fields as readonly AdminContributionField[]) {
            if (!isPlainObject(rawField)) {
                throw invalidAdminInput(`AdminContribution "${contributionId}" action "${action.id}" contains an invalid field.`);
            }
            assertAllowedOwnKeys(rawField, ALLOWED_FIELD_KEYS, `AdminContribution "${contributionId}" action "${action.id}" field`);
            const field = rawField as unknown as AdminContributionField;
            if (!isValidToolsSandboxIdentifier(field.key)
                || typeof field.label !== "string" || !field.label.trim()
                || !ALLOWED_FIELD_KINDS.has(field.kind)
                || (field.required !== undefined && typeof field.required !== "boolean")) {
                throw invalidAdminInput(`AdminContribution "${contributionId}" action "${action.id}" contains an invalid field.`);
            }
            if (field.optionsFromOperation !== undefined) {
                const optOp = opsByName.get(field.optionsFromOperation);
                if (!optOp) {
                    throw invalidAdminInput(`AdminContribution "${contributionId}" field "${field.key}" references undeclared optionsFromOperation "${field.optionsFromOperation}".`);
                }
                if (optOp.mutates) {
                    throw invalidAdminInput(`AdminContribution "${contributionId}" field "${field.key}" optionsFromOperation "${field.optionsFromOperation}" must be read-only (mutates: false).`);
                }
            }
        }
        actionsById.set(action.id, action);
    }

    const tableIds = new Set<string>();
    for (const rawTable of view.tables as readonly AdminContributionTable[]) {
        if (!isPlainObject(rawTable)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" contains an invalid table definition.`);
        }
        assertAllowedOwnKeys(rawTable, ALLOWED_TABLE_KEYS, `AdminContribution "${contributionId}" table`);
        const table = rawTable as unknown as AdminContributionTable;
        if (!isValidToolsSandboxIdentifier(table.id)
            || typeof table.title !== "string" || !table.title.trim()
            || !isValidToolsSandboxIdentifier(table.listOperation)
            || !isValidToolsSandboxIdentifier(table.rowKey)
            || !Array.isArray(table.columns) || !Array.isArray(table.rowActions)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" contains an invalid table definition.`);
        }
        if (tableIds.has(table.id)) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" has duplicate table id "${table.id}".`);
        }
        tableIds.add(table.id);
        const listOp = opsByName.get(table.listOperation);
        if (!listOp) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" references undeclared listOperation "${table.listOperation}".`);
        }
        if (listOp.mutates) {
            throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" listOperation "${table.listOperation}" must be read-only (mutates: false).`);
        }
        for (const rawCol of table.columns as readonly AdminContributionColumn[]) {
            if (!isPlainObject(rawCol)) {
                throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" contains an invalid column.`);
            }
            assertAllowedOwnKeys(rawCol, ALLOWED_COLUMN_KEYS, `AdminContribution "${contributionId}" table "${table.id}" column`);
            const col = rawCol as unknown as AdminContributionColumn;
            if (!isValidToolsSandboxIdentifier(col.key)
                || typeof col.label !== "string" || !col.label.trim()
                || !ALLOWED_COLUMN_KINDS.has(col.kind)) {
                throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" contains an invalid column.`);
            }
        }
        for (const rowActionId of table.rowActions) {
            const act = actionsById.get(rowActionId);
            if (!act) {
                throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" references undeclared rowAction "${rowActionId}".`);
            }
            if (act.scope !== "row") {
                throw invalidAdminInput(`AdminContribution "${contributionId}" table "${table.id}" rowAction "${rowActionId}" must have scope "row".`);
            }
        }
    }

    return assertDeclarativeJsonValue(view, `contribution(${contributionId}).view`) as AdminContributionView;
}

/**
 * Immutable startup registry of trusted host AdminContributions.
 * Validated once at construction; no runtime registration API is exposed.
 */
export class AdminContributionRegistry {
    private readonly _contributions: readonly SerializableAdminContribution[];
    private readonly _opsByName = new Map<string, CompiledAdminOperation>();
    private readonly _routes: readonly AdminContributionRouteBinding[];

    constructor(contributions: readonly AdminContribution[] = []) {
        if (!Array.isArray(contributions)) {
            throw invalidAdminInput("adminContributions must be an array.");
        }

        const ajv = new AjvCtor({ allErrors: true, strict: false });
        const seenContributionIds = new Set<string>();
        const seenNormalizedNames = new Map<string, string>();
        const seenRoutes = new Set<string>();

        // Seed built-in protocol operations, HTTP routes, native tools, platform
        // tools, and MCP tool names so no host extension can collide on any surface.
        for (const builtin of OPERATIONS) {
            seenNormalizedNames.set(normalizeAdminOperationKey(builtin.name), `built-in:${builtin.name}`);
            seenRoutes.add(`${builtin.method} ${builtin.path.replace(/\/+$/, "") || "/"}`);
        }
        for (const reserved of [
            ...COPILOT_NATIVE_TOOL_NAMES,
            ...reservedPlatformToolNames(),
            ...RESERVED_CLIENT_TOOL_NAMES,
        ]) {
            const norm = normalizeAdminOperationKey(reserved);
            if (!seenNormalizedNames.has(norm)) {
                seenNormalizedNames.set(norm, `reserved-tool:${reserved}`);
            }
        }

        const serializableContributions: SerializableAdminContribution[] = [];
        const routeBindings: AdminContributionRouteBinding[] = [];

        for (const raw of contributions) {
            if (!raw || typeof raw !== "object") {
                throw invalidAdminInput("Each AdminContribution must be an object.");
            }
            if (typeof raw.id !== "string" || !CONTRIBUTION_ID_RE.test(raw.id) || RESERVED_CONTRIBUTION_IDS.has(raw.id)) {
                throw invalidAdminInput(`Invalid AdminContribution id "${String((raw as any).id)}".`);
            }
            if (seenContributionIds.has(raw.id)) {
                throw invalidAdminInput(`Duplicate AdminContribution id "${raw.id}".`);
            }
            seenContributionIds.add(raw.id);

            if (!Array.isArray(raw.operations)) {
                throw invalidAdminInput(`AdminContribution "${raw.id}" must declare an operations array.`);
            }

            const localOpsByName = new Map<string, AdminContributionOperation>();
            const serializableOps: SerializableAdminContributionOperation[] = [];

            for (const op of raw.operations) {
                if (!op || typeof op !== "object") {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" contains an invalid operation.`);
                }
                if (typeof op.name !== "string" || !OPERATION_NAME_RE.test(op.name)) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation name "${String((op as any).name)}" is invalid.`);
                }
                const normName = normalizeAdminOperationKey(op.name);
                const conflict = seenNormalizedNames.get(normName);
                if (conflict !== undefined) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" conflicts with "${conflict}".`);
                }
                seenNormalizedNames.set(normName, `${raw.id}:${op.name}`);

                if (op.access !== "fleet:admin") {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" must declare access: "fleet:admin".`);
                }
                if (!ALLOWED_HTTP_METHODS.has(op.method)) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" has unsupported HTTP method "${String(op.method)}".`);
                }
                if (typeof op.mutates !== "boolean") {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" must declare boolean mutates.`);
                }
                if (op.method === "GET" && op.mutates) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" cannot be a mutating GET.`);
                }
                if (typeof op.path !== "string" || !SAFE_OP_PATH_RE.test(op.path) || op.path.includes("..")) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" path must contain only plain segments and :param tokens.`);
                }
                if (typeof op.summary !== "string" || !op.summary.trim()) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" requires a non-empty summary.`);
                }
                if (!isPlainObject(op.inputSchema) || !isPlainObject(op.outputSchema)) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" must declare plain object inputSchema and outputSchema.`);
                }
                if (typeof op.authorize !== "function" || typeof op.handler !== "function") {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" must provide authorize() and handler() functions.`);
                }

                // Validate path segments against params declarations.
                const templateParams = [...op.path.matchAll(/:([\w]+)/g)].map((m) => m[1]);
                const declaredPathParams = (Object.entries(op.params || {}) as Array<[string, any]>)
                    .filter(([, spec]) => spec?.in === "path")
                    .map(([key, spec]) => spec.name || key);
                if (templateParams.length !== declaredPathParams.length
                    || [...templateParams].sort().join(",") !== [...declaredPathParams].sort().join(",")) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" path params do not match path "${op.path}".`);
                }

                const subPath = `${ADMIN_EXTENSIONS_PATH_PREFIX}/${raw.id}${op.path === "/" ? "" : op.path}`;
                const routeKey = `${op.method} ${subPath.replace(/\/+$/, "") || "/"}`;
                if (seenRoutes.has(routeKey)) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" duplicates route "${routeKey}".`);
                }
                seenRoutes.add(routeKey);

                const safeInputSchema = assertDeclarativeJsonValue(op.inputSchema, `${raw.id}.${op.name}.inputSchema`) as Record<string, unknown>;
                const safeOutputSchema = assertDeclarativeJsonValue(op.outputSchema, `${raw.id}.${op.name}.outputSchema`) as Record<string, unknown>;
                const strictInputSchema = enforceNoAdditionalProperties(safeInputSchema);

                let validateInputFn: ReturnType<typeof ajv.compile>;
                let validateOutputFn: ReturnType<typeof ajv.compile>;
                try {
                    validateInputFn = ajv.compile(strictInputSchema);
                } catch (err: any) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" has invalid inputSchema: ${err?.message ?? err}`);
                }
                try {
                    validateOutputFn = ajv.compile(safeOutputSchema);
                } catch (err: any) {
                    throw invalidAdminInput(`AdminContribution "${raw.id}" operation "${op.name}" has invalid outputSchema: ${err?.message ?? err}`);
                }

                const serializable: SerializableAdminContributionOperation = Object.freeze({
                    name: op.name,
                    method: op.method,
                    path: op.path,
                    fullPath: `/api/v1${subPath}`,
                    ...(op.params ? { params: assertDeclarativeJsonValue(op.params, `${raw.id}.${op.name}.params`) as Operation["params"] } : {}),
                    summary: op.summary,
                    access: "fleet:admin" as const,
                    inputSchema: strictInputSchema,
                    outputSchema: safeOutputSchema,
                    mutates: op.mutates,
                });

                const compiled: CompiledAdminOperation = {
                    contributionId: raw.id,
                    operation: op,
                    serializable,
                    validateInput: (val) => Boolean(validateInputFn(val)),
                    describeInputError: () => ajv.errorsText(validateInputFn.errors),
                    validateOutput: (val) => Boolean(validateOutputFn(val)),
                    describeOutputError: () => ajv.errorsText(validateOutputFn.errors),
                };

                this._opsByName.set(op.name, compiled);
                localOpsByName.set(op.name, op);
                serializableOps.push(serializable);
                routeBindings.push(Object.freeze({
                    contributionId: raw.id,
                    subPath,
                    operation: serializable,
                }));
            }

            const safeView = validateViewStructure(raw.id, raw.view, localOpsByName);
            serializableContributions.push(Object.freeze({
                id: raw.id,
                view: safeView,
                operations: Object.freeze(serializableOps),
            }));
        }

        this._contributions = Object.freeze(serializableContributions);
        this._routes = Object.freeze(routeBindings);
        Object.freeze(this);
    }

    listSerializable(): readonly SerializableAdminContribution[] {
        return this._contributions;
    }

    listRouteBindings(): readonly AdminContributionRouteBinding[] {
        return this._routes;
    }

    hasOperation(name: string): boolean {
        return this._opsByName.has(name);
    }

    async invoke(
        principal: AdminContributionPrincipal | null | undefined,
        operationName: string,
        rawInput: unknown = {},
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (!principal || !principal.isAdmin) {
            throw forbiddenAdmin("Administrator authority (fleet:admin) is required.");
        }
        if (typeof operationName !== "string" || !operationName.trim()) {
            throw invalidAdminInput("Admin operation name is required.");
        }
        const compiled = this._opsByName.get(operationName);
        if (!compiled) {
            throw Object.assign(new Error(`Unknown admin extension operation: ${operationName}`), {
                code: "NOT_FOUND",
                status: 404,
            });
        }

        const inputObj = rawInput === undefined || rawInput === null ? {} : rawInput;
        if (!isPlainObject(inputObj)) {
            throw invalidAdminInput(`Input for admin operation "${operationName}" must be a plain object.`);
        }
        if (!compiled.validateInput(inputObj)) {
            throw invalidAdminInput(`Invalid input for admin operation "${operationName}": ${compiled.describeInputError()}`);
        }

        const frozenPrincipal: AdminContributionPrincipal = Object.freeze({
            provider: principal.provider,
            subject: principal.subject,
            isAdmin: true,
            adminScope: principal.adminScope,
            roles: Object.freeze([...(principal.roles ?? [])]),
        });
        const frozenInput = Object.freeze({ ...inputObj });

        let allowed: boolean;
        try {
            allowed = Boolean(await compiled.operation.authorize(frozenPrincipal, frozenInput));
        } catch (err) {
            if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) throw err;
            throw Object.assign(new Error("Host authorization failed."), { code: "INTERNAL_ERROR", status: 500 });
        }
        if (!allowed) {
            throw forbiddenAdmin(`Host authorization denied admin operation "${operationName}".`);
        }

        const timeoutSignal = AbortSignal.timeout(ADMIN_HANDLER_TIMEOUT_MS);
        const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        // If the caller disconnected during start() or authorize(), return 504 immediately
        // without starting the host handler (prevents passing an already-aborted signal to host code).
        if (effectiveSignal.aborted) {
            throw Object.assign(new Error("Host admin operation timed out or was aborted."), {
                code: "INTERNAL_ERROR",
                status: 504,
            });
        }
        let output: unknown;
        let onAbort: (() => void) | null = null;
        try {
            // Race handler against effectiveSignal so timeout/abort is enforced even if handler ignores signal.
            const abortPromise = new Promise<never>((_resolve, reject) => {
                onAbort = () => reject(Object.assign(new Error("Host admin operation timed out or was aborted."), {
                    code: "INTERNAL_ERROR",
                    status: 504,
                }));
                effectiveSignal.addEventListener("abort", onAbort, { once: true });
            });
            const handlerPromise = Promise.resolve().then(() => compiled.operation.handler(frozenPrincipal, frozenInput, effectiveSignal));
            // Absorb late rejections from an abandoned handler after timeout/abort wins the race.
            handlerPromise.catch(() => {});
            output = await Promise.race([
                handlerPromise,
                abortPromise,
            ]);
        } catch (err) {
            if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) throw err;
            if ((err as any)?.status === 504 && (err as any)?.code === "INTERNAL_ERROR") throw err;
            throw Object.assign(new Error("Host admin operation failed."), { code: "INTERNAL_ERROR", status: 500 });
        } finally {
            if (onAbort) effectiveSignal.removeEventListener("abort", onAbort);
        }

        if (!compiled.validateOutput(output)) {
            throw Object.assign(
                new Error(`Admin operation "${operationName}" returned a response failing outputSchema validation.`),
                { code: "INTERNAL_ERROR", status: 500 },
            );
        }

        return output;
    }
}
