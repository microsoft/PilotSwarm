/**
 * PilotSwarm CLI for ToolsSandbox management, session selection/inspection,
 * and manifest-driven host administrative operations:
 *
 *   pilotswarm sandboxes profiles|defaults|create|list|get|detach|delete|retire
 *   pilotswarm sessions create|list|get|delete
 *   pilotswarm admin list|invoke|<contribution-id> <operation>
 *
 * All sandbox and admin operations derive from the shared
 * `TOOLS_SANDBOX_OPERATION_SPECS` table in `pilotswarm-sdk` so argument names,
 * result fields, and refusal codes match SDK, Web API, MCP, and Agent Tools.
 */

import * as os from "node:os";
import * as path from "node:path";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    TOOLS_SANDBOX_OPERATION_SPECS,
    createSessionBlobStore,
    FilesystemArtifactStore,
    formatSandboxPerson,
    formatToolsSandboxError,
    normalizeAdminOperationKey,
    runToolsSandboxOperation,
} from "pilotswarm-sdk";
import { bootstrapApiAuth } from "./auth/cli.js";

/**
 * Canonical CLI command descriptors derived directly from the shared
 * operation list (protocol.js -> TOOLS_SANDBOX_OPERATION_SPECS).
 */
export const CLI_TOOLS_SANDBOX_COMMANDS = Object.freeze(
    TOOLS_SANDBOX_OPERATION_SPECS.map((spec) => Object.freeze({
        operation: spec.operation,
        toolName: spec.toolName,
        cliPath: spec.cliPath,
        admin: spec.admin,
        paramNames: spec.paramNames,
        description: spec.description,
    })),
);

const GLOBAL_FLAG_NAMES = new Set(["help", "json", "apiUrl", "api-url", "store", "schema"]);

function camelToKebab(name) {
    return String(name).replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function parseRawArgs(argv) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === "--help" || token === "-h") {
            flags.help = true;
        } else if (token === "--json") {
            flags.json = true;
        } else if (token.startsWith("--")) {
            const eqIdx = token.indexOf("=");
            if (eqIdx !== -1) {
                const key = token.slice(2, eqIdx);
                flags[key] = token.slice(eqIdx + 1);
            } else {
                const key = token.slice(2);
                const next = argv[i + 1];
                if (next === undefined || next.startsWith("--")) {
                    flags[key] = true;
                } else {
                    flags[key] = next;
                    i++;
                }
            }
        } else {
            positional.push(token);
        }
    }
    return { flags, positional };
}

function getFlag(flags, camelName) {
    if (Object.prototype.hasOwnProperty.call(flags, camelName)) return flags[camelName];
    const kebab = camelToKebab(camelName);
    if (Object.prototype.hasOwnProperty.call(flags, kebab)) return flags[kebab];
    return undefined;
}

/** Reject unknown CLI flags identically across commands. */
function assertAllowedFlags(flags, allowedCamelNames) {
    const allowed = new Set(GLOBAL_FLAG_NAMES);
    for (const name of allowedCamelNames) {
        allowed.add(name);
        allowed.add(camelToKebab(name));
    }
    const unknown = Object.keys(flags).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
        throw Object.assign(
            new Error(`Unknown flag(s): ${unknown.map((u) => `--${u}`).join(", ")}`),
            { code: "INVALID_INPUT", status: 400 },
        );
    }
}

function requireStringValue(raw, flagName) {
    if (typeof raw !== "string" || raw.length === 0) {
        throw Object.assign(
            new Error(`Flag --${flagName} requires an explicit value.`),
            { code: "INVALID_INPUT", status: 400 },
        );
    }
    return raw;
}

function parseBooleanValue(raw, flagName) {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw Object.assign(new Error(`Invalid boolean for --${flagName}: ${raw}`), { code: "INVALID_INPUT", status: 400 });
}

/** Reject bare flags (`true`), empty strings, and non-integer text; never coerce `true` to `1`. */
function parseIntegerValue(raw, flagName) {
    if (typeof raw !== "string" || !/^[0-9]+$/.test(raw.trim())) {
        throw Object.assign(
            new Error(`Expected an explicit positive integer for --${flagName}.`),
            { code: "INVALID_INPUT", status: 400 },
        );
    }
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n)) {
        throw Object.assign(new Error(`Expected integer for --${flagName}, got "${raw}"`), { code: "INVALID_INPUT", status: 400 });
    }
    return n;
}

function parseJsonOrObject(raw, flagName) {
    if (raw === undefined) return undefined;
    if (typeof raw === "boolean") {
        throw Object.assign(new Error(`Flag --${flagName} requires a JSON value.`), { code: "INVALID_INPUT", status: 400 });
    }
    if (typeof raw === "object") return raw;
    try {
        return JSON.parse(String(raw));
    } catch {
        throw Object.assign(new Error(`Invalid JSON for --${flagName}`), { code: "INVALID_INPUT", status: 400 });
    }
}

export function parseSelectionFlag(raw, { allowNull = false } = {}) {
    if (raw === undefined) return undefined;
    const text = requireStringValue(raw, "selection").trim();
    if (allowNull && (text === "null" || text === "clear" || text === "none")) {
        return null;
    }
    if (text === "worker" || text === "null") {
        return { kind: "null" };
    }
    if (text.startsWith("dedicated:")) {
        return { kind: "dedicated", profileId: text.slice("dedicated:".length) };
    }
    if (text.startsWith("shared:")) {
        return { kind: "shared", sandboxId: text.slice("shared:".length) };
    }
    if (text.startsWith("{")) {
        return parseJsonOrObject(text, "selection");
    }
    throw Object.assign(
        new Error(`Invalid sandbox selection "${text}". Use worker, dedicated:<profileId>, shared:<sandboxId>, or JSON.`),
        { code: "INVALID_INPUT", status: 400 },
    );
}

export function parseWorkspaceFlag(raw) {
    if (raw === undefined) return undefined;
    const text = requireStringValue(raw, "workspace").trim();
    if (text === "null" || text === "none") return null;
    if (text.startsWith("{")) return parseJsonOrObject(text, "workspace");
    const colon = text.indexOf(":");
    if (colon === -1) return { root: text };
    const root = text.slice(0, colon);
    const folder = text.slice(colon + 1);
    return folder ? { root, folder } : { root };
}

function formatPerson(person) {
    if (!person || typeof person !== "object") return "a person";
    return person.name ? `${person.by || "a person"} (${person.name})` : (person.by || "a person");
}

/**
 * Project any session record emitted by CLI JSON so person fields never
 * expose provider, subject, email, or sign-in name — only `{ by: "a person", name? }`.
 */
function sanitizeSessionForCli(session) {
    if (!session || typeof session !== "object") return session;
    const out = { ...session };
    delete out.ownerEmail;
    delete out.ownerProvider;
    delete out.ownerSubject;
    if (out.owner && typeof out.owner === "object") {
        if (out.owner.by === "a person") {
            out.owner = formatSandboxPerson(out.owner.name ?? null);
        } else {
            out.owner = formatSandboxPerson(out.owner.displayName ?? out.owner.name ?? null);
        }
    }
    return out;
}

function formatSelection(selection) {
    if (!selection) return "none";
    if (selection.kind === "null") return "Worker (null)";
    if (selection.kind === "dedicated") return `Dedicated (${selection.profileId})`;
    if (selection.kind === "shared") return selection.sandboxId ? `Shared (${selection.sandboxId})` : "Shared";
    return JSON.stringify(selection);
}

function formatWorkspaceSummary(sb) {
    if (sb?.workspace?.folders?.length) {
        return sb.workspace.folders.map((f) => f.name).join(", ");
    }
    return "none";
}

function resolveMode(flags) {
    const store = getFlag(flags, "store");
    if (store !== undefined) return { mode: "direct", store: requireStringValue(store, "store") };
    const apiUrl = String(getFlag(flags, "apiUrl") || process.env.PILOTSWARM_API_URL || "").trim();
    if (apiUrl) return { mode: "web", apiUrl: apiUrl.replace(/\/+$/, "") };
    if (process.env.DATABASE_URL) return { mode: "direct", store: process.env.DATABASE_URL };
    throw Object.assign(
        new Error(
            "No deployment configured — pass --api-url <url> (or set PILOTSWARM_API_URL), "
            + "or --store <postgres-url> for direct access.",
        ),
        { code: "INVALID_INPUT", status: 400 },
    );
}

/**
 * Direct mode never invents an administrator principal. It requires
 * explicit PILOTSWARM_CLI_ACTOR_PROVIDER + PILOTSWARM_CLI_ACTOR_SUBJECT and
 * requires PILOTSWARM_CLI_SANDBOX_ADMIN=true for admin operations.
 */
function resolveDirectCliCaller() {
    const provider = process.env.PILOTSWARM_CLI_ACTOR_PROVIDER?.trim();
    const subject = process.env.PILOTSWARM_CLI_ACTOR_SUBJECT?.trim();
    if (!provider || !subject) {
        throw Object.assign(
            new Error(
                "Direct-mode CLI sandbox operations require explicit PILOTSWARM_CLI_ACTOR_PROVIDER and PILOTSWARM_CLI_ACTOR_SUBJECT (or pass --api-url).",
            ),
            { code: "PORTAL_AUTH_REQUIRED", status: 401 },
        );
    }
    const email = process.env.PILOTSWARM_CLI_ACTOR_EMAIL?.trim() || undefined;
    const displayName = process.env.PILOTSWARM_CLI_ACTOR_NAME?.trim() || null;
    const isAdmin = process.env.PILOTSWARM_CLI_SANDBOX_ADMIN === "true";
    return {
        provider,
        subject,
        ...(email ? { email } : {}),
        displayName,
        isAdmin,
        adminScope: "unrestricted",
        roles: isAdmin ? ["admin"] : ["user"],
    };
}

async function defaultCreateContext(flags) {
    const resolved = resolveMode(flags);
    if (resolved.mode === "web") {
        const { getAccessToken } = await bootstrapApiAuth(resolved.apiUrl, { interactive: true });
        const mgmt = new PilotSwarmManagementClient({ apiUrl: resolved.apiUrl, getAccessToken });
        const client = new PilotSwarmClient({ apiUrl: resolved.apiUrl, getAccessToken });
        await mgmt.start();
        await client.start();
        return {
            mode: "web",
            caller: {
                provider: "web",
                subject: "authenticated",
                isAdmin: false,
                adminScope: "unrestricted",
                roles: ["user"],
            },
            mgmt,
            client,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    // Validate explicit actor BEFORE opening any database connections.
    const caller = resolveDirectCliCaller();
    const sessionStateDir = process.env.SESSION_STATE_DIR
        || path.join(os.homedir(), ".copilot", "session-state");
    const artifactStore = createSessionBlobStore(process.env, { sessionStateDir })
        ?? new FilesystemArtifactStore(path.join(path.dirname(sessionStateDir), "artifacts"));
    const schemaFlag = getFlag(flags, "schema");
    const cmsSchema = (schemaFlag !== undefined ? requireStringValue(schemaFlag, "schema") : undefined)
        || process.env.PILOTSWARM_CMS_SCHEMA || undefined;
    const mgmt = new PilotSwarmManagementClient({ store: resolved.store, cmsSchema, artifactStore });
    const client = new PilotSwarmClient({ store: resolved.store, cmsSchema });
    await mgmt.start();
    await client.start();
    return {
        mode: "direct",
        caller,
        mgmt,
        client,
        close: async () => {
            await client.stop().catch(() => {});
            await mgmt.stop().catch(() => {});
        },
    };
}

function makeWriters(deps = {}) {
    return {
        stdout: deps.stdout ?? ((s) => process.stdout.write(s)),
        stderr: deps.stderr ?? ((s) => process.stderr.write(s)),
        createContext: deps.createContext ?? defaultCreateContext,
    };
}

function emitResult(writers, flags, result, renderHuman) {
    if (flags.json) {
        writers.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        writers.stdout(`${renderHuman(result)}\n`);
    }
}

function emitError(writers, flags, err) {
    const env = formatToolsSandboxError(err);
    if (flags.json) {
        writers.stderr(`${JSON.stringify(env)}\n`);
    } else {
        writers.stderr(`[pilotswarm] ${env.code}: ${env.message}\n`);
    }
    return 1;
}

const SANDBOXES_USAGE = `pilotswarm sandboxes — manage ToolsSandbox profiles, defaults, and named sandboxes

Usage:
  pilotswarm sandboxes profiles [--agentId <id>] [--json]
  pilotswarm sandboxes defaults get [--json]
  pilotswarm sandboxes defaults set --scope <user|deployment> --selection <worker|dedicated:<id>|shared:<id>|null|json> [--json]
  pilotswarm sandboxes create --name <name> --profileId <id> --idempotencyKey <key> [--workspace <root[:folder]|json>] [--json]
  pilotswarm sandboxes list [--includeDeleted] [--json]
  pilotswarm sandboxes get --sandboxId <id> [--json]
  pilotswarm sandboxes detach --sandboxId <id> --sessionId <id> --version <n> [--json]
  pilotswarm sandboxes delete --sandboxId <id> --version <n> [--json]
  pilotswarm sandboxes stop --sandboxId <id> --version <n> [--json]
  pilotswarm sandboxes restart --sessionId <id> [--json]
  pilotswarm sandboxes retire --sandboxId <id> --version <n> [--dryRun] [--reason <text>] [--json]`;

const SESSIONS_USAGE = `pilotswarm sessions — create, inspect, list, and delete sessions with ToolsSandbox placement

Usage:
  pilotswarm sessions create [--agent <name>] [--model <model>] [--title <title>] [--workspace <root[:folder]|json>] [--toolsSandbox <worker|dedicated:<id>|shared:<id>|json>] [--json]
  pilotswarm sessions list [--json]
  pilotswarm sessions get <sessionId> [--json]
  pilotswarm sessions delete <sessionId> [--json]`;

const ADMIN_USAGE = `pilotswarm admin — inspect and invoke startup-registered host administrative extensions

Usage:
  pilotswarm admin list [--json]
  pilotswarm admin invoke --operation <name> [--input <json>] [--json]
  pilotswarm admin <contribution-id> <operation> [--<field> <value>...] [--input <json>] [--json]`;

function findSpec(operation) {
    const spec = TOOLS_SANDBOX_OPERATION_SPECS.find((s) => s.operation === operation);
    if (!spec) throw new Error(`Unknown ToolsSandbox operation: ${operation}`);
    return spec;
}

function parseCallIdsFlag(raw) {
    const text = requireStringValue(raw, "callIds").trim();
    if (text.startsWith("[")) {
        const parsed = parseJsonOrObject(text, "callIds");
        if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((v) => typeof v !== "string" || !v.trim())) {
            throw Object.assign(new Error("Flag --callIds must be a non-empty list of call IDs."), { code: "INVALID_INPUT", status: 400 });
        }
        return parsed.map((v) => v.trim());
    }
    const items = text.split(",").map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) {
        throw Object.assign(new Error("Flag --callIds must be a non-empty list of call IDs."), { code: "INVALID_INPUT", status: 400 });
    }
    return items;
}

function buildArgsForSpec(spec, flags, positionalRest) {
    assertAllowedFlags(flags, spec.paramNames);
    const args = {};
    for (const name of spec.paramNames) {
        const raw = getFlag(flags, name);
        if (raw === undefined) continue;
        const prop = spec.parameters.properties[name];
        if (name === "selection") {
            args[name] = parseSelectionFlag(raw, { allowNull: true });
        } else if (name === "workspace") {
            args[name] = parseWorkspaceFlag(raw);
        } else if (name === "callIds") {
            args[name] = parseCallIdsFlag(raw);
        } else if (name === "input") {
            args[name] = parseJsonOrObject(raw, name);
        } else if (prop?.type === "boolean") {
            args[name] = parseBooleanValue(raw, name);
        } else if (prop?.type === "integer" || prop?.type === "number") {
            args[name] = parseIntegerValue(raw, name);
        } else {
            args[name] = requireStringValue(raw, name);
        }
    }
    if (args.sandboxId === undefined && spec.paramNames.includes("sandboxId") && positionalRest[0]) {
        args.sandboxId = positionalRest[0];
    } else if (args.sessionId === undefined && spec.paramNames.includes("sessionId") && !spec.paramNames.includes("sandboxId") && positionalRest[0]) {
        args.sessionId = positionalRest[0];
    }
    if (spec.operation === "stopToolsSandboxCompute" || spec.operation === "restartToolsSandbox") {
        const envOrigin = process.env.PILOTSWARM_ORIGINATING_SESSION_ID?.trim();
        if (envOrigin) {
            args.originatingSessionId = envOrigin;
        }
    }
    return args;
}

export async function runSandboxesCommand(argv, deps = {}) {
    const writers = makeWriters(deps);
    const { flags, positional } = parseRawArgs(argv);
    const sub = positional[0];
    if (!sub || flags.help) {
        writers.stdout(`${SANDBOXES_USAGE}\n`);
        return 0;
    }

    let opName;
    let restPositional = positional.slice(1);
    if (sub === "profiles") {
        opName = "listToolsSandboxProfiles";
    } else if (sub === "defaults") {
        const sub2 = positional[1];
        if (sub2 === "get") {
            opName = "getToolsSandboxDefaults";
            restPositional = positional.slice(2);
        } else if (sub2 === "set") {
            opName = "setToolsSandboxDefault";
            restPositional = positional.slice(2);
        } else {
            return emitError(writers, flags, Object.assign(
                new Error(`Unknown defaults subcommand "${sub2 ?? ""}". Expected get or set.`),
                { code: "INVALID_INPUT", status: 400 },
            ));
        }
    } else if (sub === "create") {
        opName = "createToolsSandbox";
    } else if (sub === "list") {
        opName = "listToolsSandboxes";
    } else if (sub === "get") {
        opName = "getToolsSandbox";
    } else if (sub === "detach") {
        opName = "detachToolsSandboxSession";
    } else if (sub === "delete") {
        opName = "deleteToolsSandbox";
    } else if (sub === "stop") {
        opName = "stopToolsSandboxCompute";
    } else if (sub === "restart") {
        opName = "restartToolsSandbox";
    } else if (sub === "retire") {
        opName = "retireToolsSandbox";
    } else {
        return emitError(writers, flags, Object.assign(
            new Error(`Unknown sandboxes subcommand: ${sub}`),
            { code: "INVALID_INPUT", status: 400 },
        ));
    }

    const spec = findSpec(opName);
    let ctx;
    try {
        const args = buildArgsForSpec(spec, flags, restPositional);
        ctx = await writers.createContext(flags);
        const result = await runToolsSandboxOperation(ctx.mgmt, spec, ctx.caller, args);

        emitResult(writers, flags, result, (res) => {
            switch (opName) {
                case "listToolsSandboxProfiles": {
                    const lines = ["Profiles:"];
                    for (const p of res.profiles ?? []) {
                        lines.push(`  ${p.profileId} (${p.revision})  ${p.label}  modes=${(p.modes ?? []).join(",")}  available=${p.available}${p.unavailableReason ? `  (${p.unavailableReason})` : ""}`);
                        if (p.whenToChoose) lines.push(`      Choose it: ${p.whenToChoose}`);
                        if (p.whatToExpect?.length) lines.push("      What to expect:", ...p.whatToExpect.map((line) => `        - ${line}`));
                    }
                    if (!res.profiles?.length) lines.push("  (none)");
                    if (res.enabled === false && res.notice) lines.push(res.notice);
                    if (res.defaults) {
                        lines.push(`Effective default: ${formatSelection(res.defaults.effective)}`);
                    }
                    return lines.join("\n");
                }
                case "getToolsSandboxDefaults":
                case "setToolsSandboxDefault":
                    return [
                        `Deployment default: ${formatSelection(res.deployment)}`,
                        `User default:       ${formatSelection(res.user)}`,
                        `Effective default:  ${formatSelection(res.effective)}`,
                    ].join("\n");
                case "createToolsSandbox":
                    return `Created sandbox ${res.name} (${res.sandboxId})  profile=${res.profileId}@${res.profileRevision}  state=${res.state}  version=${res.version}  owner=${formatPerson(res.owner)}${res.replayed ? "  (replayed)" : ""}`;
                case "listToolsSandboxes": {
                    const rows = res.sandboxes ?? [];
                    if (!rows.length) return "No named sandboxes.";
                    return rows.map((sb) =>
                        `${sb.sandboxId}  ${sb.name || "(unnamed)"}  state=${sb.state}  members=${sb.boundSessionCount}${sb.workspace ? `  workspace=${formatWorkspaceSummary(sb)}` : ""}  version=${sb.version}  owner=${formatPerson(sb.owner)}`,
                    ).join("\n");
                }
                case "getToolsSandbox":
                    return [
                        `Sandbox:   ${res.name || "(unnamed)"} (${res.sandboxId})`,
                        `State:     ${res.state}  (version ${res.version})`,
                        `Profile:   ${res.profileId}@${res.profileRevision}`,
                        `Workspace: ${formatWorkspaceSummary(res)}`,
                        `Members:   ${(res.boundSessionIds ?? []).length} (${(res.boundSessionIds ?? []).join(", ") || "none"})`,
                        `Owner:     ${formatPerson(res.owner)}`,
                        `Cleanup:   ${res.pendingCleanup?.count ?? 0} pending`,
                    ].join("\n");
                case "detachToolsSandboxSession":
                    return `Detached session ${res.sessionId} from ${res.sandboxId} (state=${res.membershipState}, version=${res.version}, permanent=${res.permanent}).`;
                case "deleteToolsSandbox":
                    return `Sandbox ${res.sandboxId}: state=${res.state}, version=${res.version}, cleanupPending=${res.cleanupPending}.`;
                case "stopToolsSandboxCompute":
                    return `Sandbox ${res.sandboxId}: state=${res.state}, version=${res.version}, stopped=${res.stopped}, cleanupPending=${res.cleanupPending}.${res.warning ? ` ${res.warning}` : ""}`;
                case "restartToolsSandbox":
                    return `Sandbox ${res.sandboxId}: state=${res.state}, version=${res.version}, ended ${res.endedCalls.length} command${res.endedCalls.length === 1 ? "" : "s"}.`;
                case "retireToolsSandbox":
                    return `Sandbox ${res.sandboxId}: retired=${res.retired}, state=${res.state}, affectedSessions=${(res.affectedSessions ?? []).length}. Retiring keeps the files in its folders and deletes files that are only in the sandbox.`;
                default:
                    return JSON.stringify(res, null, 2);
            }
        });
        return 0;
    } catch (err) {
        return emitError(writers, flags, err);
    } finally {
        await ctx?.close?.();
    }
}

export async function runSessionsCommand(argv, deps = {}) {
    const writers = makeWriters(deps);
    const { flags, positional } = parseRawArgs(argv);
    const sub = positional[0];
    if (!sub || flags.help) {
        writers.stdout(`${SESSIONS_USAGE}\n`);
        return 0;
    }

    let ctx;
    try {
        if (sub === "create") {
            assertAllowedFlags(flags, ["agent", "model", "title", "workspace", "toolsSandbox"]);
            const agentRaw = getFlag(flags, "agent");
            const modelRaw = getFlag(flags, "model");
            const titleRaw = getFlag(flags, "title");
            const agent = agentRaw !== undefined ? requireStringValue(agentRaw, "agent") : undefined;
            const model = modelRaw !== undefined ? requireStringValue(modelRaw, "model") : undefined;
            const title = titleRaw !== undefined ? requireStringValue(titleRaw, "title") : undefined;
            const workspaceRaw = getFlag(flags, "workspace");
            const workspace = workspaceRaw !== undefined ? parseWorkspaceFlag(workspaceRaw) : undefined;
            const toolsSandboxRaw = getFlag(flags, "toolsSandbox");
            const toolsSandbox = toolsSandboxRaw !== undefined ? parseSelectionFlag(toolsSandboxRaw) : undefined;
            ctx = await writers.createContext(flags);
            const directOwner = ctx.mode === "direct" && ctx.caller?.provider && ctx.caller?.subject
                ? { provider: ctx.caller.provider, subject: ctx.caller.subject, displayName: ctx.caller.displayName ?? null }
                : undefined;
            const created = agent
                ? await ctx.client.createSessionForAgent(agent, {
                    ...(model ? { model } : {}),
                    ...(title ? { title } : {}),
                    ...(directOwner ? { owner: directOwner } : {}),
                    ...(workspace !== undefined ? { workspace } : {}),
                    ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
                })
                : await ctx.client.createSession({
                    ...(model ? { model } : {}),
                    ...(directOwner ? { owner: directOwner } : {}),
                    ...(workspace !== undefined ? { workspace } : {}),
                    ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
                });
            const payload = {
                sessionId: created.sessionId,
                toolsSandbox: created.toolsSandbox ?? null,
            };
            emitResult(writers, flags, payload, (res) =>
                `Created session ${res.sessionId}  toolsSandbox=${formatSelection(res.toolsSandbox?.selection)}`,
            );
            return 0;
        }
        if (sub === "list") {
            assertAllowedFlags(flags, []);
            ctx = await writers.createContext(flags);
            const rawSessions = await ctx.mgmt.listSessions();
            const sessions = (rawSessions ?? []).map(sanitizeSessionForCli);
            emitResult(writers, flags, { sessions }, (res) => {
                if (!res.sessions?.length) return "No sessions.";
                return res.sessions.map((s) =>
                    `${s.sessionId}  status=${s.status ?? "unknown"}  toolsSandbox=${formatSelection(s.toolsSandbox?.selection)}`,
                ).join("\n");
            });
            return 0;
        }
        if (sub === "get") {
            assertAllowedFlags(flags, ["sessionId"]);
            const sessionIdFlag = getFlag(flags, "sessionId");
            const sessionId = positional[1] || (sessionIdFlag !== undefined ? requireStringValue(sessionIdFlag, "sessionId") : undefined);
            if (!sessionId) {
                throw Object.assign(new Error("sessionId is required."), { code: "INVALID_INPUT", status: 400 });
            }
            ctx = await writers.createContext(flags);
            const rawSession = await ctx.mgmt.getSession(String(sessionId));
            if (!rawSession) {
                throw Object.assign(new Error(`Session "${sessionId}" not found.`), { code: "NOT_FOUND", status: 404 });
            }
            const session = sanitizeSessionForCli(rawSession);
            emitResult(writers, flags, session, (s) => [
                `Session:      ${s.sessionId}`,
                `Status:       ${s.status ?? "unknown"}`,
                `ToolsSandbox: ${formatSelection(s.toolsSandbox?.selection)}`,
                ...(s.toolsSandbox ? [
                    `ComputeState: ${s.toolsSandbox.computeState ?? "n/a"}`,
                    `Membership:   ${s.toolsSandbox.membershipState}`,
                ] : []),
            ].join("\n"));
            return 0;
        }
        if (sub === "delete") {
            assertAllowedFlags(flags, ["sessionId"]);
            const sessionIdFlag = getFlag(flags, "sessionId");
            const sessionId = positional[1] || (sessionIdFlag !== undefined ? requireStringValue(sessionIdFlag, "sessionId") : undefined);
            if (!sessionId) {
                throw Object.assign(new Error("sessionId is required."), { code: "INVALID_INPUT", status: 400 });
            }
            ctx = await writers.createContext(flags);
            await ctx.mgmt.deleteSession(String(sessionId));
            emitResult(writers, flags, { sessionId: String(sessionId), deleted: true }, (d) =>
                `Deleted session ${d.sessionId}`,
            );
            return 0;
        }
        throw Object.assign(new Error(`Unknown sessions subcommand: ${sub}`), { code: "INVALID_INPUT", status: 400 });
    } catch (err) {
        return emitError(writers, flags, err);
    } finally {
        await ctx?.close?.();
    }
}

function coerceDynamicAdminInput(op, flags) {
    const props = op.inputSchema?.properties ?? {};
    const propKeys = Object.keys(props);
    assertAllowedFlags(flags, ["input", ...propKeys]);
    const input = {};
    for (const [key, prop] of Object.entries(props)) {
        if (GLOBAL_FLAG_NAMES.has(key)) continue;
        const val = getFlag(flags, key);
        if (val === undefined) continue;
        if (prop?.type === "boolean") input[key] = parseBooleanValue(val, key);
        else if (prop?.type === "integer") input[key] = parseIntegerValue(val, key);
        else if (prop?.type === "number") {
            const strVal = requireStringValue(val, key);
            const n = Number(strVal);
            if (!Number.isFinite(n)) {
                throw Object.assign(new Error(`Expected number for --${key}, got "${strVal}"`), { code: "INVALID_INPUT", status: 400 });
            }
            input[key] = n;
        } else if (prop?.type === "object" || prop?.type === "array") input[key] = parseJsonOrObject(val, key);
        else input[key] = requireStringValue(val, key);
    }
    // `--input <json>` overrides or supplies any field (including names that collide with CLI flags).
    const rawInput = getFlag(flags, "input");
    if (rawInput !== undefined) {
        Object.assign(input, parseJsonOrObject(rawInput, "input"));
    }
    return input;
}

export async function runAdminCommand(argv, deps = {}) {
    const writers = makeWriters(deps);
    const { flags, positional } = parseRawArgs(argv);
    const sub = positional[0];
    if (!sub || flags.help) {
        writers.stdout(`${ADMIN_USAGE}\n`);
        return 0;
    }

    let ctx;
    try {
        if (sub === "list") {
            const spec = findSpec("listAdminContributions");
            const args = buildArgsForSpec(spec, flags, positional.slice(1));
            ctx = await writers.createContext(flags);
            const result = await runToolsSandboxOperation(ctx.mgmt, spec, ctx.caller, args);
            emitResult(writers, flags, result, (res) => {
                const list = res.contributions ?? [];
                if (!list.length) return "No host administrative extensions registered.";
                return list.map((c) =>
                    `${c.id}  ${c.view?.title || c.id}  operations=${(c.operations ?? []).map((o) => o.name).join(",")}`,
                ).join("\n");
            });
            return 0;
        }
        if (sub === "invoke") {
            const spec = findSpec("invokeAdminOperation");
            const args = buildArgsForSpec(spec, flags, positional.slice(1));
            ctx = await writers.createContext(flags);
            const result = await runToolsSandboxOperation(ctx.mgmt, spec, ctx.caller, args);
            emitResult(writers, flags, result, (res) => JSON.stringify(res.result ?? res, null, 2));
            return 0;
        }

        // Manifest-driven: `pilotswarm admin <contribution-id> <operation>`
        const contributionId = sub;
        const operationArg = positional[1];
        if (!operationArg) {
            throw Object.assign(
                new Error(`Expected operation name: pilotswarm admin ${contributionId} <operation>`),
                { code: "INVALID_INPUT", status: 400 },
            );
        }
        ctx = await writers.createContext(flags);
        const manifest = await ctx.mgmt.listAdminContributions(ctx.caller);
        const contrib = (manifest?.contributions ?? []).find((c) => c.id === contributionId);
        if (!contrib) {
            throw Object.assign(
                new Error(`Admin contribution "${contributionId}" not found.`),
                { code: "NOT_FOUND", status: 404 },
            );
        }
        const targetKey = normalizeAdminOperationKey(operationArg);
        const op = (contrib.operations ?? []).find(
            (o) => o.name === operationArg || normalizeAdminOperationKey(o.name) === targetKey,
        );
        if (!op) {
            throw Object.assign(
                new Error(`Operation "${operationArg}" not found on admin contribution "${contributionId}".`),
                { code: "NOT_FOUND", status: 404 },
            );
        }
        const input = coerceDynamicAdminInput(op, flags);
        const result = await ctx.mgmt.invokeAdminOperation(ctx.caller, { operation: op.name, input });
        emitResult(writers, flags, result, (res) => JSON.stringify(res.result ?? res, null, 2));
        return 0;
    } catch (err) {
        return emitError(writers, flags, err);
    } finally {
        await ctx?.close?.();
    }
}
