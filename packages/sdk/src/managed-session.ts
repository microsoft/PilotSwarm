import { CAPABILITY_TOOL_SPECS, capabilityToolDeclarations } from "./capability-runtime.js";
import { DURABLE_COMPOSITION_SPAWN_DESCRIPTION, DURABLE_SPAWN_DESCRIPTION } from "./base-agent-policy.js";
import { isCapabilityToolGrant, isToolCeiling, TOOL_CEILING_PARAMETER, TOOL_GRANT_PARAMETER, type CapabilityToolGrant, type ToolCeiling } from "./tool-grant.js";
import { isNativeChildEvent, settleNativeSubagents, guardNativeExternalTools } from "./native-subagents.js";
import {
    bindShellProcess, defaultProcessHost, killListedShellsEach, killProcessTree, killShellProcessScopes, listedShellTask, shellProcessScope,
    taskProcessAlive, type ListedShell, type ListedShellKill, type ListedShellsKillOptions, type ProcessHost, type ProcessIdentity, type ShellProcessScope,
} from "./process-tree.js";
import { fenceControlBridge } from "./control-bridge-fence.js";
import { COPILOT_RUNTIME_EXIT_MARKER, copilotRuntimeExitMessage, isCopilotTransportLossMessage, type CopilotRuntimeExit, type CopilotRuntimeWatch } from "./copilot-runtime-monitor.js";
import { defineTool, type Tool } from "@github/copilot-sdk";
import type { AnyCopilotSession as CopilotSession } from "./copilot-client.js";
import type { CopilotSdkVersion } from "./copilot-sdk-version.js";
import { splitSystemContextBlock } from "./prompt-system-context.js";
import type { ToolFactsAccessor } from "./tool-facts-accessor.js";
import { normalizeCanvasResponseContract as normalizeCanvasContractShared } from "./canvas-app-manifest.js";
import { CANVAS_SLOT_RANGE } from "../api/src/canvas-slots.js";
import { CANVAS_LIVE_STATE_MAX_BYTES } from "./canvas-support.js";
import { artifactUri } from "../api/src/artifact-uri.js";
// One list gates BOTH halves of every manager tool: the declaration in the
// manager bundle and the per-turn handler below.
import { holdsManagerBundle } from "./agent-manager-tools.js";
// Same arrangement for the provider budget tools: holdsProviderTools() gates
// the declarations in systemToolDefs() and the handlers in runTurn().
import { holdsProviderTools, providerToolDefs, providerToolsUnavailable } from "./provider-tools.js";
import type { CycleReport, TurnAction, TurnResult, TurnOptions, ManagedSessionConfig, CapturedEvent } from "./types.js";
import { INTAKE_ENDED_BEFORE_SEND_MESSAGE } from "./types.js";
import {
    sanitizeSignalWaitReason,
    validateSignalWaitNames,
    validateSignalWaitTimeout,
} from "./session-signals.js";
import type { MessageAgentDelivery } from "./parent-turn-control.js";
import type { ReasoningEffort, ContextTier } from "./model-providers.js";
import { LiveTurnCoalescer } from "./live-turn.js";
import { ShellOutputCoalescer } from "./shell-output-coalescer.js";
import { STREAMING_EVENT_TYPES, TURN_RESULT_EXCLUDED_EVENT_TYPES } from "./turn-result-events.js";
import { MAX_CHOICES_BYTES, MAX_CRON_REASON_BYTES, MAX_OVERSIZED_REPLY_CORRECTIONS, MAX_QUESTION_BYTES, MAX_TURN_REPLY_BYTES, MAX_WAIT_REASON_BYTES, boundQuestionAndChoices, buildOversizedReplyEvent, buildOversizedReplyFeedback, jsonBytes, truncateReplyText, truncateTokenLimitText, utf8Bytes } from "./kv-bounds.js";
import { isRequiredWorkspaceExtra, mergeWorkspaceChange, sameWorkspace, validateManagedWorkspaceExtraNames, validateWorkspaceText } from "./workspace-check.js";
import { attachedFoldersOf, loadsFromSandbox, parseSkillFile, readLoadFiles, resolveLoadPath } from "./workspace-loads.js";
import { findOverlappingWorkerRoots } from "./tools-sandbox-windows-path.js";
import { formatLoadSkillResult, sessionCanReadWorkerDisk, SKILL_FOLDER_CAPABILITY_NOTICE } from "./skills.js";
import { readyNewFolders } from "./tools-sandbox-new-folder.js";
import { formatSandboxSkillNote } from "./tools-sandbox-skill-files.js";
import { groupSkipped, parseRepoAgentFile } from "./workspace-repo-agents.js";
import { SHARED_SANDBOX_FOLDERS_MESSAGE, foldersBusyMessage, isToolsSandboxError, isToolsSandboxProviderError } from "./tools-sandbox.js";
import { boundWorkerTools } from "./tools-sandbox-routing.js";
import type { ReconciledCallEntry } from "./tools-sandbox-journal.js";
import { callSucceeded, describeEarlierCalls, describeMayStillRun } from "./tools-sandbox-earlier-calls.js";
import { EndCommands, recoveredToolResult } from "./tools-sandbox-call-end.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { NativeTaskObserver, nativeTaskAgentMarks } from "./native-task-observer.js";
import { SPAWN_WORKFLOW_MILESTONE_TOOL_SPEC, SPAWN_WORKFLOW_TOOL_SPEC, type SpawnWorkflowToolArgs } from "./workflow/tool-spec.js";
import {
    CHILD_WORKFLOWS_TOOL_SPEC, readWorkflowToolSpec, SEND_WORKFLOW_INPUT_TOOL_SPEC, updateWorkflowToolSpec,
    WORKFLOW_CHILD_WORKFLOWS_TOOL, workflowToolErrorPayload,
} from "./workflow/tools.js";
import { workflowTestModeFromEnv } from "./workflow/test-mode-switch.js";
import { ENABLE_WORKFLOWS_TOOL, ENABLE_WORKFLOWS_TOOL_SPEC, type WorkflowContextMode } from "./workflow/guidance.js";
import { WORKFLOW_DEFINITION_TOOL, workflowDefinitionToolSpec } from "./workflow/definition-tool.js";
import { RESPOND_SESSION_REQUEST_TOOL, RESPOND_SESSION_REQUEST_TOOL_SPEC, workflowRespondFailure } from "./workflow/request-service.js";
import { COMPLETE_WORKFLOW_NODE_TOOL, COMPLETE_WORKFLOW_NODE_TOOL_SPEC, workflowCompletionFailure } from "./workflow/agent-node-service.js";
import { sanitizeWorkflowErrorText } from "./workflow/failure.js";
import { answerAsksParent, turnAskedForAnswer, turnScheduleEffect, workflowAgentReminderText } from "./workflow/agent-reminder.js";
import { WORKFLOW_ASK_USER_REFUSAL } from "./workflow/input-policy.js";
import { workflowScheduleRefusal } from "./workflow/agent-scheduling.js";
import { WORKFLOW_SCRIPT_CANVAS_TOOLS, WorkflowToolAuthorityError, workflowScriptCanvasResult } from "./workflow/tool-policy.js";
import type { WorkflowScriptInvocation } from "./types.js";
import type { CanvasOperations } from "./canvas-operations.js";
import { interceptWorkflowTestTools } from "./workflow/test-agent-tools.js";
import { TOOLS_SANDBOX_SELECTION_SCHEMA } from "./tools-sandbox-tools.js";
import { WorkflowStoreError } from "./workflow/store-primitives.js";
import { SYSTEM_WORKFLOW_LOCKED, isSystemWorkflowManagerSession } from "./workflow/system-workflow-policy.js";

/**
 * Mutable state shared between the wait tool handler and runTurn().
 * @internal
 */
interface TurnState {
    pendingActions: TurnAction[];
    queuedActions: TurnAction[];
    /**
     * Aborted when the turn is stopped, aborted or settled by force, and when it ends. PilotSwarm's own tools see its
     * signal as `invocation.turnSignal`, so work in flight (a `decide` provider call) stops with the turn.
     */
    stop?: AbortController;
    /**
     * "This turn starts no more commands in the sandbox": aborted with `stop`, at the time limit of the turn, and when a
     * Workflow step has reported, whose turn goes on for its reply. Every sandbox call of the turn carries its signal.
     */
    commands?: AbortController;
    /** For the ids of the sandbox calls. Each prompt in the conversation starts a new one: a model service can count its call ids from there. */
    modelRun?: string;
    /** Calls per tool name in this turn (TurnOptions.toolCallCounts). A wrapped tool counts its own with `invocation.countTurnCall`. */
    toolCallCounts?: Map<string, number>;
    cycleReport?: CycleReport;
    session: CopilotSession | null;
    waitThreshold: number;
    /**
     * Session workspaces: the deny hook saw a set_session_workspace call
     * that its handler has not answered yet. Tool calls sent after it in
     * the same model message are refused (review R3).
     */
    workspaceChangeRequested?: boolean;
    /**
     * Session workspaces: the record with the changes set_session_workspace
     * accepted earlier in this turn; undefined until one is accepted. Later
     * calls in the turn merge into it.
     */
    workspaceDraft?: import("./types.js").SessionWorkspace | null;
    /** Session workspaces: paths of the extra folders attached by a change in this turn. */
    workspaceDraftPaths?: Record<string, string>;
    /** Session workspaces: set_session_workspace calls of one turn run one at a time, in order. */
    workspaceQueue?: Promise<unknown>;
}

const DEFAULT_WAIT_TOOL_DESCRIPTION ="The ONLY way to wait, pause, delay, or pause-before-retry inside a turn: a durable timer that survives " +
    "restarts and may resume on a different worker (set preserveWorkerAffinity=true for node-local work). " +
    "NEVER use bash sleep, setTimeout, setInterval, or any other external timing mechanism. " +
    "Do NOT keep burning tokens in an in-turn polling loop; after one brief immediate re-check at most, yield with a durable timer. " +
    "For recurring or periodic schedules, use the cron tool instead (cron_at for wall-clock schedules); if it is " +
    "genuinely ambiguous whether the task should become an ongoing monitor, clarify first.";

/**
 * show_artifact — the declaration AND the per-turn handler both build from this
 * one spec.
 *
 * Every other system tool here carries a "keep in sync with systemToolDefs()"
 * comment because the schema is written twice: once as a declaration stub (what
 * the LLM is shown at session-create time) and once as the real handler in
 * runTurn(). A tool that exists in only one of those two places is broken in a
 * particularly quiet way — a handler with no declaration is invisible to the
 * model, and a declaration with no handler returns "stub". Sharing the object
 * removes the drift instead of commenting about it.
 */
const SHOW_ARTIFACT_TOOL_SPEC = {
    description:
        "Display one of this session's artifacts in the user's portal: the right-hand panel switches to Files "
        + "and opens that file in its preview, live, while they are watching. "
        + "HTML renders as a real rendered page (charts, tables, layout, its own scripts), not as source. "
        + "Markdown, diffs, CSV, images and source files each get their matching viewer. "
        + "Use it the moment you finish building or updating something visual, and when the user asks to see, show, open, or look at a file. "
        + "The artifact must already exist on this session — write it first, then show it. "
        + "This does NOT end your turn and does not replace explaining your work: keep writing your normal reply. "
        + "Returns a shareable deep link that reopens this exact preview, so include that link in your reply for anyone reading later.",
    parameters: {
        type: "object",
        properties: {
            filename: {
                type: "string",
                description: "Artifact filename on this session, exactly as it was written (e.g. 'outage-graph.html').",
            },
            fullscreen: {
                type: "boolean",
                description:
                    "Open the preview full screen instead of beside the chat. Default false. "
                    + "Use true for dashboards and wide documents that need the room; leave false when the user should keep reading the conversation alongside it.",
            },
            note: {
                type: "string",
                description: "Optional one-line caption describing what the user is being shown.",
            },
        },
        required: ["filename"],
    },
    handler: async () => "stub",
} as const;

/**
 * The canvas tools — declaration AND per-turn handler both build from these
 * specs, the same drift-proofing SHOW_ARTIFACT_TOOL_SPEC uses.
 *
 * Every session has them, root and sub-agent alike, and every session draws
 * only its OWN canvases — up to ten slots (canvas.html, canvas2..canvas10),
 * each with a rev and an agent-chosen name. The parent's canvases and a
 * child's are fully independent surfaces.
 */
/**
 * The canvas response contract, normalized to its canonical shape or refused.
 *
 * The contract is the SECURITY boundary for interactive canvases: the browser
 * accepts a postMessage from the canvas iframe only when it names a declared
 * action and matches its field types exactly, and accepts NOTHING when no
 * contract was drawn. Keeping the grammar tiny — flat actions, primitive
 * fields, hard caps — is what keeps the browser-side validator simple enough
 * to trust.
 */
// The contract grammar and the CANVAS-APP-MANIFEST extractor live together in
// canvas-app-manifest.ts: a manifest's embedded contract passes through the
// SAME normalizer this module applies to the tool argument. Re-exported so
// existing importers (tests included) keep their path.
export { normalizeCanvasResponseContract } from "./canvas-app-manifest.js";

const DRAW_CANVAS_TOOL_SPEC = {
    description:
        `Replace one of this session's canvases (persistent visual surfaces rendered live in the portal; slot ${CANVAS_SLOT_RANGE}, `
        + "default 1) with a complete self-contained HTML document. Draw when the user asks for something visual or a "
        + "graphic would greatly clarify an outcome — most replies need no drawing, and drawing switches the user's view. "
        + "Layout change = draw_canvas; content change = update_canvas(patch) (far cheaper). Exactly one source: inline "
        + "html (empty string clears), or fromArtifact to render a stored app server-side without the bytes entering your "
        + "context. Do not paste canvas links in replies. Before an interactive or shared canvas, load_skill(\"canvas-apps\"); "
        + "for layout, charts and the sandbox rules, load_skill(\"html-visuals\").",
    parameters: {
        type: "object",
        properties: {
            html: {
                type: "string",
                description: "The complete HTML document to display. Empty string clears the canvas.",
            },
            note: {
                type: "string",
                description: "Optional one-line caption for this revision (shown in the canvas header and activity feed).",
            },
            slot: {
                type: "number",
                description: `Which canvas to draw, ${CANVAS_SLOT_RANGE}. Default 1. Slots are independent surfaces with their own revisions.`,
            },
            name: {
                type: "string",
                description: "Friendly name for this canvas, shown beside its revision (e.g. 'Poker table', 'Metrics'). Max 60 chars; omitting it keeps the current name.",
            },
            fromArtifact: {
                type: "object",
                description:
                    "Render a stored HTML artifact onto the canvas SERVER-SIDE (never read_artifact + re-paste). "
                    + "Mutually exclusive with html. The result returns the app's interface card (manifest summary + "
                    + "effective responseContract).",
                properties: {
                    sessionId: { type: "string", description: "Session that owns the source artifact. Defaults to this session." },
                    filename: { type: "string", description: "Source artifact filename, e.g. 'app-release-signoff.html' (artifact names are flat: no directories)." },
                    expectedSha256: { type: "string", description: "Optional precondition: fail with SHA_MISMATCH (no draw) if the source bytes hash differently." },
                },
                required: ["filename"],
            },
            responseContract: {
                type: "object",
                description:
                    "Optional: makes the canvas interactive. Shape {\"actions\":{\"<name>\":{\"<field>\":\"string\"|\"number\"|"
                    + "\"boolean\"|\"json\"}}} (\"?\" suffix = optional). Page controls post parent.postMessage({type:'canvas-action', "
                    + "action, data}, '*'); conforming posts reach you as '[canvas-action] {...}' user messages. A fromArtifact "
                    + "draw uses the embedded CANVAS-APP-MANIFEST contract unless you override it. Omit for display-only. "
                    + "Full protocol: load_skill(\"canvas-apps\").",
            },
            session_id: {
                type: "string",
                description: "Use an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused.",
            },
        },
        required: [],
    },
    handler: async () => "stub",
} as const;

const CANVAS_LIVE_STATE_MAX_KB = Math.round(CANVAS_LIVE_STATE_MAX_BYTES / 1024);

const UPDATE_CANVAS_TOOL_SPEC = {
    description:
        `Send a data tick to a canvas page WITHOUT replacing the document (slot ${CANVAS_SLOT_RANGE}, default 1): content changed, `
        + "layout did not. Exactly one of data (REPLACE the whole state — first tick after a draw, wholesale refresh) or "
        + "patch (RFC 7386 merge patch — ONLY the changed subtree; null deletes a key; tens of tokens). The page's "
        + "applyData(state) always gets the complete merged state. Ticks never steal the screen but DO mark the canvas "
        + `unseen. Cap ${CANVAS_LIVE_STATE_MAX_KB} KB merged; ≥100 ms between ticks per slot. For state several PEOPLE write, use canvas_kv instead.`,
    parameters: {
        type: "object",
        properties: {
            data: {
                type: "object",
                description: "REPLACE the whole state (exclusive with patch). The complete payload for the page's applyData().",
            },
            patch: {
                type: "object",
                description: "RFC 7386 merge patch (exclusive with data). Only the changed subtree; null deletes a key; merged into the current state server-side.",
            },
            note: {
                type: "string",
                description: "Optional one-line caption for the activity feed.",
            },
            slot: {
                type: "number",
                description: `Which canvas to tick, ${CANVAS_SLOT_RANGE}. Default 1.`,
            },
            session_id: {
                type: "string",
                description: "Use an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused.",
            },
        },
        required: [],
    },
    handler: async () => "stub",
} as const;

const SHOW_CANVAS_TOOL_SPEC = {
    description:
        `Turn the user's view to an ALREADY-DRAWN canvas (slot ${CANVAS_SLOT_RANGE}, default 1) without redrawing: no bytes, no new `
        + "revision, nothing is marked unseen. Use when the conversation returns to something you drew earlier. "
        + "Respects a dismissal the same way draws do.",
    parameters: {
        type: "object",
        properties: {
            slot: { type: "number", description: `Which canvas to present, ${CANVAS_SLOT_RANGE}. Default 1.` },
            session_id: {
                type: "string",
                description: "Use an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused.",
            },
        },
        required: [],
    },
    handler: async () => "stub",
} as const;

const READ_CANVAS_TOOL_SPEC = {
    description:
        `Read one of this session's canvases back as HTML, paged (slot ${CANVAS_SLOT_RANGE}, default 1). `
        + "Use it before iterating on an existing drawing, and after context regeneration — the canvas survives even "
        + "when your memory of drawing it does not. "
        + "Read selectively: page with offset/maxBytes rather than round-tripping a large document every turn.",
    parameters: {
        type: "object",
        properties: {
            offset: { type: "number", description: "Character offset to start reading from (default 0)." },
            slot: { type: "number", description: `Which canvas to read, ${CANVAS_SLOT_RANGE}. Default 1.` },
            maxBytes: { type: "number", description: "Maximum characters to return (default 65536, cap 262144)." },
            manifestOnly: {
                type: "boolean",
                description: "Only the interface card (manifest summary + armed responseContract), no bytes — the cheap way to re-learn an interactive canvas.",
            },
            include_data: {
                type: "boolean",
                description: `Also return the current tick state (\`live\`: merged data, seq, writer; up to ${CANVAS_LIVE_STATE_MAX_KB} KB). Use to resync before patching.`,
            },
            session_id: {
                type: "string",
                description: "Use an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused.",
            },
        },
    },
    handler: async () => "stub",
} as const;

const CANVAS_KV_TOOL_SPEC = {
    description:
        `The canvas KV store: durable per-key shared state for an interactive canvas app (slot ${CANVAS_SLOT_RANGE}, default 1). `
        + "Every permitted viewer and you write it; every viewer sees each change live (~50 ms) with NO redraw and NO turn. "
        + "Use it for app state (app/<item>), requests from the page (req/<id>: read on wake, land each in done|failed), "
        + "and notes to the page (evt/<n>). One key per item — never a list in one key. "
        + "get/list read; put/delete write (put accepts ifMatch: 0 = create only, N = current rev must be N). "
        + "Values are ≤16 KB; 1000 keys and 2 MB per canvas. Load the canvas-apps skill (load_skill) for the protocol.",
    parameters: {
        type: "object",
        properties: {
            op: { type: "string", enum: ["get", "put", "list", "delete"], description: "get one key · list a prefix · put a value · delete a key." },
            key: { type: "string", description: "Key for get/put/delete, e.g. app/item/5502432 or req/7f3a. Letters, digits, . _ / - only." },
            value: { description: "put: the value to store (any JSON). The page reads it back as-is." },
            prefix: { type: "string", description: "list: key prefix, e.g. req/ or app/. Omit for everything." },
            limit: { type: "number", description: "list: page size (≤200)." },
            after: { type: "string", description: "list: cursor — the last key of the previous page." },
            ifMatch: { type: "number", description: "put/delete: compare-and-swap. 0 = the key must not exist (claim); N = the current rev must be N." },
            slot: { type: "number", description: `Which canvas, ${CANVAS_SLOT_RANGE}. Default 1.` },
            session_id: { type: "string", description: "Use an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused." },
        },
        required: ["op"],
    },
    handler: async () => "stub",
} as const;

const PUBLISH_CANVAS_APP_TOOL_SPEC = {
    description:
        "Publish the canvas on a slot as a reusable app that EVERY session in the deployment can find and draw. "
        + "Copies the document to a pinned artifact app-<name>.html and writes the catalog card (shared fact apps/<name>) "
        + "from the document's CANVAS-APP-MANIFEST — which MUST carry an `interface` block (keys, requests, events) so "
        + "another agent can drive the app from the card alone. Call it when the user says to share the app with the "
        + "team. Publishing is a disclosure: publish the SHELL, never a page with data baked in.",
    parameters: {
        type: "object",
        properties: {
            name: { type: "string", description: "Catalog slug, e.g. release-signoff. Lowercase letters, digits, dashes. Republishing the same name replaces the card." },
            description: { type: "string", description: "The text the catalog RANKS on. Say WHEN to use the app: 'Use when several approvers sign off a release train together.' Not the mechanics." },
            tags: { type: "array", items: { type: "string" }, description: "Optional catalog tags, e.g. [\"review\", \"release\"]." },
            slot: { type: "number", description: `Which canvas to publish, ${CANVAS_SLOT_RANGE}. Default 1.` },
            session_id: { type: "string", description: "Publish an ANCESTOR session's canvas, not your own. Pass its id, or \"parent\": the agent that started your Workflow, else your parent agent. Siblings, children and unrelated sessions are refused." },
        },
        required: ["name", "description"],
    },
    handler: async () => "stub",
} as const;

const FIND_CANVAS_APP_TOOL_SPEC = {
    description:
        "Search the deployment's catalog of published canvas apps. LOOK BEFORE BUILDING: when the user asks for an app "
        + "(a board, a poll, a sign-off sheet, a review workbench), search first and offer an existing one. Returns ranked "
        + "cards {key, name, description, tags, kv, source}. Then read_facts(key_pattern=\"apps/<name>\", scope=\"shared\") "
        + "for the full card — its `interface` tells you the KV keys and req/* ops the app speaks — and "
        + "draw_canvas({fromArtifact: card.source}) to put it on screen.",
    parameters: {
        type: "object",
        properties: {
            query: { type: "string", description: "The situation, in words: 'review a pull request diff', 'team availability', 'release sign-off'." },
            limit: { type: "number", description: "Max results (default 8, cap 20)." },
        },
        required: ["query"],
    },
    handler: async () => "stub",
} as const;

const LOAD_SKILL_TOOL_SPEC = {
    description:
        "Load a skill's full instructions on demand. The system prompt lists the available skills by name with a "
        + "one-line description; call this with a name when the task at hand matches one (e.g. canvas-apps before building "
        + "an interactive canvas, html-visuals before a dashboard). The body is returned once as this tool's result — "
        + "do not call it again for the same skill in one session, except to get the current skill folder after a "
        + "package update or worker move.",
    parameters: {
        type: "object",
        properties: {
            name: { type: "string", description: "Skill name exactly as listed in the system prompt's skills index, or an exact skill ref returned by search_capabilities." },
        },
        required: ["name"],
    },
    handler: async () => "stub",
} as const;

/**
 * Section 4.12: load_skill with `path`, for sessions that have the workspace
 * tools. Every other session keeps LOAD_SKILL_TOOL_SPEC byte for byte (C1).
 */
const LOAD_SKILL_WITH_PATH_TOOL_SPEC = {
    description: LOAD_SKILL_TOOL_SPEC.description
        + " Or load a skill from a file: `path` names a skill folder (holding SKILL.md), or that SKILL.md, inside your working "
        + "folder or an extra folder (absolute, or relative to the working folder). Its body comes back now, and it stays loaded in "
        + "this session, winning over a repo or personal skill of the same name. `unload` drops a skill loaded by path. "
        + "Shared folders can be written by others: load only what you trust.",
    parameters: {
        type: "object",
        properties: {
            name: LOAD_SKILL_TOOL_SPEC.parameters.properties.name,
            path: { type: "string", description: "A skill folder, or its SKILL.md, inside your working folder or an extra folder." },
            unload: { type: "string", description: "The name of a skill loaded by path, to drop from this session." },
        },
    },
    handler: async () => "stub",
} as const;

const LOAD_AGENT_TOOL_SPEC = {
    description:
        "Load an agent from an .agent.md file inside your working folder or an extra folder (absolute path, or relative to the "
        + "working folder). It runs as a native task through the task tool, on the session's model. This turn ends after the load, "
        + "and the next turn continues your task with the agent available. It stays loaded in this session, winning over a repo or "
        + "personal agent of the same name. `unload` drops an agent loaded this way. Shared folders can be written by others: load "
        + "only what you trust.",
    parameters: {
        type: "object",
        properties: {
            path: { type: "string", description: "The .agent.md file, inside your working folder or an extra folder." },
            unload: { type: "string", description: "The name of an agent loaded by path, to drop from this session." },
        },
    },
    handler: async () => "stub",
} as const;

/** message_agent's delivery choice and stop_agent_turn (parent turn controls). Shared by the stubs and the live tools. */
const MESSAGE_AGENT_DELIVER_SCHEMA = {
    type: "string",
    enum: ["next_turn", "now"],
    description: "next_turn (default): queue the message as the sub-agent's next prompt. now: steer it into the sub-agent's RUNNING turn, which reads it at its next model call; use it to redirect a child mid-task. Without a running turn that takes steers, the message is queued for the next turn and the result says so.",
} as const;
const STOP_AGENT_TURN_DESCRIPTION =
    "Stop the CURRENT turn of a running sub-agent and keep the sub-agent alive (cancel_agent ends the sub-agent instead). "
    + "Give it its next task with message_agent. Waits up to 15 seconds and reports stopped, too late (the turn had already finished its model run), no running turn, or still pending.";
const STOP_AGENT_TURN_PARAMETERS = {
    type: "object",
    properties: {
        agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
        reason: { type: "string", description: "Optional reason, shown in the sub-agent's transcript" },
    },
    required: ["agent_id"],
} as const;

const CHILD_SESSION_RESULT_SCHEMA = {
    type: "object",
    additionalProperties: true,
    properties: {
        verdict: {
            type: "string",
            enum: ["success", "partial", "blocked", "failed", "cancelled", "timed_out"],
            description: "Outcome verdict.",
        },
        summary: { type: "string", description: "Compact outcome summary." },
        factsWritten: {
            type: "array",
            description: "Facts produced by the child. Prefer objects with a key; string keys are accepted for compatibility.",
            items: {
                oneOf: [
                    { type: "string" },
                    { type: "object", required: ["key"], properties: { key: { type: "string" } }, additionalProperties: true },
                ],
            },
        },
        artifactsWritten: {
            type: "array",
            description: "Artifacts produced by the child. Prefer objects with a path; string paths are accepted for compatibility.",
            items: {
                oneOf: [
                    { type: "string" },
                    { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: true },
                ],
            },
        },
        blockers: { type: "array", items: { type: "string" } },
        nextActions: { type: "array", items: { type: "string" } },
    },
} as const;

function hasAssistantToolCalls(message: any): boolean {
    return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
}

// Invisible characters a model emits when it is asked to say nothing but the
// turn still demands a final answer. JS `trim()` does NOT remove these: they are
// Unicode format characters (Cf), not White_Space, so `"\u200b".trim()` is still
// one character long and every "blank" filter keyed on trim() lets them through.
//
// Observed: an agent on a fast monitoring cron was told to "end the turn
// silently" on a quiet cycle. Having no way to emit nothing, it produced a
// zero-width space each cycle — a real assistant.message the SDK dutifully
// recorded and every UI dutifully rendered as an empty "Agent:" line, once a
// minute, forever.
const INVISIBLE_CONTENT_CHARS = /[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** Strip invisible/zero-width characters, then whitespace. */
export function stripInvisibleContent(value: string): string {
    return value.replace(INVISIBLE_CONTENT_CHARS, "").trim();
}

function isBlankAssistantContent(content: unknown): boolean {
    if (content == null) return true;
    if (typeof content === "string") return stripInvisibleContent(content).length === 0;
    if (Array.isArray(content)) return content.length === 0;
    return false;
}

function sanitizeMessageContent(message: any): number {
    if (!message || typeof message !== "object") return 0;
    if (message.content == null) {
        message.content = "";
        return 1;
    }
    if (!Array.isArray(message.content)) return 0;

    let normalized = 0;
    const parts = message.content.filter((part: any) => part != null);
    if (parts.length !== message.content.length) normalized += 1;
    for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (Object.prototype.hasOwnProperty.call(part, "text") && part.text == null) {
            part.text = "";
            normalized += 1;
        }
    }
    if (normalized > 0) message.content = parts;
    return normalized;
}

/**
 * Response-only message fields that carry no information when null.
 *
 * OpenAI and Azure emit these and accept them coming back. Strict
 * OpenAI-compatible endpoints do not — they validate the request schema and
 * reject unknown keys outright instead of ignoring them. Fireworks answers
 * `400 Extra inputs are not permitted, field: 'messages[N].refusal', value:
 * None`, and only once the conversation is long enough for a message carrying
 * one to re-enter the replayed history. So the provider looks healthy for
 * several turns and then fails, which makes it easy to misread as flakiness.
 *
 * The same class of bug is well documented against other clients for
 * `stream_options`, `promptCacheKey`, `service_tier`, and replayed
 * `tool_calls[].call_id`. Stripping is safe precisely because it is limited to
 * null values: a null `refusal` says nothing that omitting it does not.
 */
const NULL_ONLY_RESPONSE_FIELDS = ["refusal", "annotations", "audio", "function_call"] as const;

function stripNullResponseOnlyFields(message: any): number {
    if (!message || typeof message !== "object") return 0;
    let stripped = 0;
    for (const field of NULL_ONLY_RESPONSE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(message, field) && message[field] == null) {
            delete message[field];
            stripped += 1;
        }
    }
    return stripped;
}

function sanitizeCopilotMessagesForReplay(messages: any): number {
    if (!Array.isArray(messages)) return 0;
    let normalized = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!message || typeof message !== "object") continue;
        if (message.role === "assistant" && !hasAssistantToolCalls(message) && isBlankAssistantContent(message.content)) {
            messages.splice(index, 1);
            normalized += 1;
            continue;
        }

        // Azure OpenAI rejects assistant tool-call messages when content is
        // null. The Copilot runtime may persist tool-only assistant turns in
        // that shape, so coerce them to the semantically-equivalent empty
        // string before sending the next turn.
        normalized += sanitizeMessageContent(message);
        normalized += stripNullResponseOnlyFields(message);
    }
    return normalized;
}

function normalizeCopilotSessionMessageHistory(session: any): number {
    let normalized = 0;
    normalized += sanitizeCopilotMessagesForReplay(session?._chatMessages);
    normalized += sanitizeCopilotMessagesForReplay(session?._systemContextMessages);
    return normalized;
}

function isEmptyAssistantTranscriptEvent(eventType: string, eventData: unknown): boolean {
    if (eventType !== "assistant.message") return false;
    if (!eventData || typeof eventData !== "object") return true;
    const data = eventData as Record<string, unknown>;
    const content = data.content ?? data.text ?? data.message;
    if (!isBlankAssistantContent(content)) return false;
    return !hasAssistantToolCalls(data) && data.toolCalls == null && data.reasoning == null;
}

function extractAssistantMessageContent(event: any): string | undefined {
    const content = event?.data?.content ?? event?.data?.text ?? event?.data?.message;
    // Same trap as isBlankAssistantContent: a zero-width-space "silent" reply is
    // not a response, and must not become the session's latest_response.
    return typeof content === "string" && stripInvisibleContent(content) ? content : undefined;
}

function hasAssistantStepOutput(eventData: unknown): boolean {
    if (!eventData || typeof eventData !== "object") return false;
    const data = eventData as Record<string, unknown>;
    if (extractAssistantMessageContent({ data }) !== undefined) return true;
    return hasAssistantToolCalls(data)
        || (Array.isArray(data.toolRequests) && data.toolRequests.length > 0)
        || (Array.isArray(data.toolCalls) && data.toolCalls.length > 0);
}

/**
 * enable_workflows where Workflows are already on, in a session whose Workflows are on demand. Such a session stays declared the
 * tool once they are on: a call of a tool the CLI was not declared is refused by the CLI itself ("Tool 'enable_workflows'
 * does not exist."), which the session shows as a Failed enable_workflows row although Workflows are on. Declared, the call
 * reaches the handler, which answers that they are already on and changes nothing.
 */
const ENABLE_WORKFLOWS_ON_TOOL_SPEC = {
    description: "Workflows are already on in this session and their tools are declared; calling this changes nothing.",
    parameters: { type: "object", properties: {} },
} as const;

/** Review RLR-F4: a second enable_workflows call while one is turning Workflows on (a parallel call in the same response). */
const ENABLE_WORKFLOWS_IN_PROGRESS = "[SYSTEM: enable_workflows was not executed: an earlier enable_workflows call in this turn "
    + "is turning Workflows on. Its result says how it ended.]";

function acknowledgeTurnBoundary(action: string): string {
    return `[SYSTEM: ${action} acknowledged. The runtime will suspend at the end of this turn. ` +
        `Finish any remaining tool results for the current step, then stop.]`;
}

/**
 * Session workspaces: a background shell or agent task that still runs.
 * CLI 1.0.83 lists a detached shell as running after its process ended, and
 * the pid it keeps may since belong to another process (process-tree.ts).
 * The busy check and the release use this one test, so a finished shell
 * neither blocks a workspace change nor gets another process killed.
 */
function backgroundTaskRuns(task: { type?: string; status?: string; pid?: unknown; startedAt?: unknown }, host?: ProcessHost, deadline?: number): boolean {
    if (task.type !== "shell" && task.type !== "agent") return false;
    if (task.status !== "running" && task.status !== "idle") return false;
    if (task.type === "shell" && typeof task.pid === "number") return taskProcessAlive(task.pid, task.startedAt, host, deadline);
    return true;
}

/** What an agent must know before it changes the folders of a running sandbox. */
const SANDBOX_RESTARTS_NOTE = "The sandbox then restarts: running programs end and /tmp is empty. Files in the session's folders stay.";

type BackgroundTaskRow = { id?: unknown; type?: string; status?: string; description?: unknown; displayName?: unknown; attachmentMode?: unknown; detached?: unknown; pid?: unknown; startedAt?: unknown };
type TurnHoldingTask = { id: string; type: "shell" | "agent"; description: string; startedAt?: string | number; partial?: boolean };

/** Issues #467/#625: attached running shells and running native agent tasks (excludes detached shells and idle entries). */
function backgroundTaskHoldsTurn(task: BackgroundTaskRow, host?: ProcessHost, deadline?: number): boolean {
    if (task.status !== "running") return false;
    if (task.type === "shell") {
        if (task.attachmentMode === "detached" || task.detached === true) return false;
        return typeof task.pid === "number" ? taskProcessAlive(task.pid, task.startedAt, host, deadline) : true;
    }
    return task.type === "agent";
}

function summarizeBackgroundTask(task: BackgroundTaskRow): TurnHoldingTask {
    const desc = (typeof task.description === "string" && task.description.trim())
        || (typeof task.displayName === "string" && task.displayName.trim()) || "(no description)";
    const startedAt = typeof task.startedAt === "string" || typeof task.startedAt === "number" ? task.startedAt : undefined;
    return { id: String(task.id ?? "unknown"), type: task.type === "agent" ? "agent" : "shell", description: desc, startedAt };
}

function formatTaskElapsed(startedAt: string | number | undefined, nowMs: number): string {
    const at = typeof startedAt === "number" ? startedAt : typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    if (!Number.isFinite(at)) return "unknown runtime";
    const s = Math.max(0, Math.floor((nowMs - at) / 1000));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

const formatTurnHoldingTasks = (tasks: ReadonlyArray<TurnHoldingTask>, nowMs: number) =>
    tasks.map((t) => `${t.type} ${t.id} ("${t.description}", ${formatTaskElapsed(t.startedAt, nowMs)}${t.partial ? ", partial" : ""})`).join("; ");
const formatTaskBullets = (tasks: ReadonlyArray<TurnHoldingTask>, nowMs: number) =>
    tasks.map((t) => `- ${t.type} ${t.id}: "${t.description}" (running ${formatTaskElapsed(t.startedAt, nowMs)})`).join("\n");
const buildWaitBackgroundRefusal = (toolName: string, tasks: ReadonlyArray<TurnHoldingTask>, nowMs: number) =>
    `${toolName} was refused because this turn cannot suspend while attached background work is still running:\n${formatTaskBullets(tasks, nowMs)}\n`
    + `Do not call ${toolName} again while this work is running. Instead, either:\n`
    + `1. End this step with a short text update; the runtime will notify you in this turn when the command ends.\n`
    + `2. Stop the command (stop_bash) if you no longer need it.\n`
    + `3. For long-lived services that should outlive a turn, start them with detach: true next time.`;
const buildBackgroundReminderText = (tasks: ReadonlyArray<TurnHoldingTask>, nowMs: number) =>
    `[SYSTEM: This turn is still open after your last message because attached background work is still running:\n${formatTaskBullets(tasks, nowMs)}\n`
    + `Stop any command you no longer need (stop_bash), or leave it running if you are still waiting for it to finish.]`;

const TERMINAL_TURN_BOUNDARY_ACTIONS = new Set(["completed", "wait", "signal_wait", "input_required", "wait_for_agents", "list_sessions", "check_agents", "set_workspace"]);
const DROPPABLE_STALE_WAIT_ACTIONS = new Set(["wait", "signal_wait", "wait_for_agents", "input_required"]);

// ── Session workspaces (docs/proposals/session-workspaces.md 4.3) ──
// One spec per tool: the declaration and the per-turn handler build from it.

const SET_SESSION_WORKSPACE_TOOL_SPEC = {
    description:
        "Change this session's folders. Working folder: { root, folder } moves to that folder of a workspace root; "
        + "{ clear: true } clears every folder and returns to the default working directory. A working-folder change "
        + "applies when this turn ends: after it is accepted, stop and end your turn. Extra folders (other folders you "
        + "can use next to the working folder, for example a log share): { extra: { <name>: { root, folder, required } } } "
        + "adds or replaces one, { extra: { <name>: null } } removes one; folders you do not name stay. An extra folder "
        + "is ready in the same turn, at the path the answer gives. required: false lets later turns run without the "
        + "folder when it cannot be attached. Refused while a background shell or task is running, unless the call "
        + "only adds extra folders.",
    parameters: {
        type: "object",
        properties: {
            root: { type: "string", description: "A workspace root name the deployment serves: the new working folder's root." },
            folder: { type: "string", description: "A folder relative to the root. Omit for the root itself." },
            clear: { type: "boolean", description: "Clear the working folder and every extra folder." },
            extra: {
                type: "object",
                description: "Extra folders by name (lowercase letters, digits, - and _). { root, folder, required } adds or replaces; null removes.",
                additionalProperties: {
                    type: ["object", "null"],
                    properties: {
                        root: { type: "string" },
                        folder: { type: "string" },
                        required: { type: "boolean", description: "false: a later turn runs without this folder when it cannot be attached. Default true." },
                    },
                },
            },
        },
    },
};

/** The same tool in a sandbox: a pod gets no folder while it runs, so an extra folder waits for the next turn too. */
export const SET_SESSION_WORKSPACE_IN_SANDBOX_DESCRIPTION = SET_SESSION_WORKSPACE_TOOL_SPEC.description
    .replace("A working-folder change applies when this turn ends:", "Every change applies when this turn ends, and the sandbox then restarts:")
    .replace("An extra folder is ready in the same turn, at the path the answer gives.", "An extra folder is ready in the next turn, at the path the answer gives.")
    .replace("Refused while a background shell or task is running, unless the call only adds extra folders.",
        "Refused while a background shell or task is running, unless it changes back to the folders that the sandbox has.");

const GET_SESSION_WORKSPACE_TOOL_SPEC = {
    description:
        "Show this session's workspace: its root and folder, the working directory path, the workspace "
        + "revision, each extra folder with its path and status, and the repo agents and skills adopted from "
        + "the checkout. Returns workspace: null when the session has none.",
    parameters: { type: "object", properties: {} },
};

/** Session workspaces: spawn_agent's workspace parameter, declared only for sessions with the workspace tools. */
const SPAWN_WORKSPACE_PARAMETER = {
    anyOf: [
        {
            type: "object",
            properties: {
                root: { type: "string", description: "A workspace root name." },
                folder: { type: "string", description: "A folder relative to the root; omit for the root itself." },
                extra: { type: "object", description: "The child's extra folders by name, as in set_session_workspace; omit for none." },
            },
        },
        { type: "null" },
        { type: "string", enum: ["none"] },
    ],
    description:
        "Optional. Omit it: the child inherits your working folder and extra folders, and deployment default folders still apply. "
        + "{ root, folder, extra }: use that folder and keep deployment default folders. null: no workspace record, but keep deployment "
        + "default folders (the person's home becomes the working folder, plus shared extras). \"none\": no working folder and no "
        + "deployment defaults; the child inherits that clearing unless it passes workspace. Give a child its own folder when it will "
        + "switch branches, stash, reset or commit while you keep working.",
};

const WORKSPACE_CHANGE_DENY_REASON =
    "The working directory is changing. This turn is ending. Stop; continue in the next turn.";

/** What a turn that fails later still did: its schedule changes, and a working-folder change or the extra-folder changes (section 4.10). */
function acceptedChanges(turnState: TurnState): TurnAction[] {
    const cwd = turnState.pendingActions.filter((action) => action.type === "set_workspace");
    return [...turnState.queuedActions.filter(({ type }) => type === "cron" || type === "cron_at" || (type === "set_workspace_extra" && cwd.length === 0)), ...cwd];
}

function hasTerminalTurnBoundary(turnState: TurnState): boolean {
    return turnState.pendingActions.some((action) => TERMINAL_TURN_BOUNDARY_ACTIONS.has(action.type));
}

function blockedAfterTurnBoundary(toolName: string): string {
    return `[SYSTEM: ${toolName} was not executed because a previous control tool already scheduled this turn to suspend. ` +
        `Stop now; the runtime will resume with the control-tool result.]`;
}

/** How the workspace tools name a workspace to the model. */
function describeWorkspaceForModel(workspace: import("./types.js").SessionWorkspace | null | undefined): string {
    if (!workspace) return "cleared (the default working directory)";
    const one = (folder: { root: string; folder?: string }) => (folder.folder ? `root "${folder.root}", folder "${folder.folder}"` : `root "${folder.root}"`);
    const extras = Object.entries(workspace.extra ?? {});
    return extras.length === 0
        ? one(workspace)
        : `${one(workspace)}; extra folders: ${extras.map(([name, extra]) => `${name} (${one(extra)}${extra.required === false ? ", optional" : ""})`).join("; ")}`;
}

function splitQualifiedModel(model: string | undefined): { provider: string; model: string } {
    const configured = String(model || "").trim();
    if (!configured) return { provider: "(default)", model: "(default)" };
    const separator = configured.indexOf(":");
    if (separator <= 0) return { provider: "(unqualified)", model: configured };
    return {
        provider: configured.slice(0, separator),
        model: configured.slice(separator + 1),
    };
}

function formatCurrentModelConfig(config: ManagedSessionConfig): string {
    const configured = String(config.model || "").trim() || "(default)";
    const { provider, model } = splitQualifiedModel(config.model);
    const reasoningEffort = config.reasoningEffort ?? "(default)";
    return [
        "Current session configured model (this turn):",
        `- provider: ${provider}`,
        `- model: ${model}`,
        `- qualified_model: ${configured}`,
        `- reasoning_effort: ${reasoningEffort}`,
    ].join("\n");
}

// ── Tool-call-as-text guard ──────────────────────────────────────
// Some models (observed on claude-opus-4.8, especially on repetitive keepalive
// cron cycles) intermittently emit a tool call as literal
// `<invoke name="...">`/`<parameter>` text inside the assistant message instead
// of a real tool_use block. That text is never executed, so a consequential
// call (store_fact, complete_agent, an ADO write, etc.) would be silently
// dropped while the transcript implies it happened. We detect the malformed
// text and re-prompt the model — bounded — to actually invoke the tool.
const MAX_TEXT_TOOL_CALL_CORRECTIONS = 2;
const MAX_REQUIRED_TOOL_CORRECTIONS = 1;
const MAX_MODEL_ERROR_CONTINUATIONS = 1;
const MODEL_STEP_ERROR_MESSAGE =
    "Model step ended with an upstream error (finishReason: error) without producing any text or tool call.";
const TEXT_TOOL_CALL_INVOKE_RE = /<(?:antml:)?invoke\s+name\s*=\s*"([^"]+)"/i;
const TEXT_TOOL_CALL_STRUCTURE_RE = /<\/(?:antml:)?invoke\s*>|<(?:antml:)?parameter\b/i;
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
/**
 * Issue 329 (review S1/S3): how long a turn error waits for its runtime's exit. The SDK rejects requests when stdio
 * closes, which can come before the process's exit event; an exit inside this window makes the error a transport loss.
 */
const RUNTIME_EXIT_GRACE_MS = 1_500;

// Zombie-turn protection. The Copilot CLI subprocess signals turn completion
// only via events; if it dies mid-turn (e.g. V8 heap OOM), session.idle never
// arrives, runTurn awaits forever, and the durable runTurn activity stays
// in-flight permanently while the session's queue backs up. Two guards settle
// the turn instead. Both are per-turn and worker-side only — no orchestration
// change. An explicit 0 disables either guard.
export const DEFAULT_TURN_TIMEOUT_MS = 20 * 60_000;
/** `signal`: the one that the tools of the turn get. It names the turn also after its end. */
export interface ActiveTurn {
    readonly turnIndex: number;
    readonly startedAt: number;
    /** The lasting name of the turn, the same for all its attempts. */
    readonly turnName?: string;
    signal?: AbortSignal;
    /** This worker still has the session. */
    readonly mayAct?: () => boolean;
}
export const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 5 * 60_000;
/** Review RT-F1: the bound on settling a model run aborted after a turn-control admission failure. */
export const CONTROL_FAILURE_QUIESCE_MS = 5_000;
/** How long one round of cancelBackgroundTasks waits for its cancels to answer before it kills what is left. */
export const TASK_CANCEL_WAIT_MS = 2_000;
/**
 * Issue 478: how long the inactivity watchdog's probe waits for the CLI to list its background tasks before it
 * declares the subprocess wedged. A genuinely hung RPC must still fail the turn fast; a responsive CLI answers in
 * milliseconds.
 */
export const WATCHDOG_PROBE_TIMEOUT_MS = 5_000;
export const WAIT_TASK_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_BACKGROUND_TASK_REMINDER_MS = 15 * 60_000;
export const TURN_LOSS_ABORT_TIMEOUT_MS = 5_000;
/**
 * Issue 478: how long a genuine turn loss (inactivity watchdog or wall-clock cap) may spend cancelling the turn's
 * background shells before it falls back to killing the listed shells by pid. The retryable error returns after this
 * teardown, so the bound caps what the loss adds to the retry's delay.
 */
export const TURN_LOSS_SHELL_CANCEL_MS = 15_000;
/**
 * Issue 478 (review r1): the part of TURN_LOSS_SHELL_CANCEL_MS reserved for the pid-kill fallback. A hung RPC — the
 * wedged-CLI case the watchdog's error names — makes the cancel consume its whole budget before it throws; without the
 * reserve the fallback would start past the deadline, read no process table, and signal nothing. Kills are synchronous
 * signals, so a few seconds suffice.
 */
export const TURN_LOSS_KILL_RESERVE_MS = 3_000;
/** Issue 385 (review C-1): how many later listings may bind the scope of a shell first bound without one. */
const SCOPE_REBIND_TRIES = 2;

/**
 * Issue 385 (review C11-1): whether a worker shutdown's kill tries every process and scope that the exit's kill would
 * try for the handle's binding (`kept`) of a shell. That kill uses the binding the shutdown's own list made (`listed`),
 * with the handle's process identity when that list bound none and the processes the handle kept since, but never the
 * handle's scope (withKeptPending in session-manager.ts). So it covers the shell only when its list bound the same
 * process (or none) and the same scope, or the handle had no scope for it.
 */
function shutdownKillCovers(listed: ListedShell | undefined, kept: ListedShell): boolean {
    if (!listed) return false;
    const same = (a: ProcessIdentity | undefined, b: ProcessIdentity | undefined) => a?.pid === b?.pid && a?.start === b?.start;
    const identity = !kept.identity || !listed.identity || same(listed.identity, kept.identity);
    const scope = !kept.scope || (listed.scope !== undefined && listed.scope.kind === kept.scope.kind
        && listed.scope.id === kept.scope.id && same(listed.scope.leader, kept.scope.leader));
    return identity && scope;
}

/**
 * Issue 385: what happened to a session's listed shells when its runtime exited. `tracked` were listed; `ended` had a
 * process left to kill; `unbound` had neither identity nor scope, so nothing could be signalled; `unconfirmed` could
 * not be confirmed ended (a process it had to check could not be read or signalled) and stay listed for the next
 * teardown; `deferred` of them were not signalled at all, because the process table could not be read in full and a
 * later kill follows; `stale` means the last listing failed or had not finished, so a shell started since may be missing;
 * `listed` means a listing finished while the runtime ran, so a session with no `tracked` shell had none running at
 * its last listing. `error` is set when the kill itself threw: what it ended is unknown and every shell stays listed.
 */
export interface LostRuntimeShells {
    tracked: number;
    ended: number;
    unbound: number;
    unconfirmed: number;
    deferred?: number;
    stale: boolean;
    listed: boolean;
    error?: unknown;
}

/**
 * Issue 385: when a lost runtime's shells were killed. `atExit`: at the exit itself, else when the handle closed
 * (ManagedSession.destroy) because no teardown killed them after the exit. `retryLater`: the handle was still open, so
 * its teardown (or a worker shutdown, for the shells its own list found) kills what this kill left.
 */
export interface LostRuntimeShellsKill {
    atExit: boolean;
    retryLater: boolean;
}

// The inactivity settle is phrased to match isCopilotConnectionClosedError()
// (orchestration/utils.ts) so the existing connection-closed recovery runs:
// release affinity, delayed retry on a fresh subprocess, bounded by
// COPILOT_CONNECTION_CLOSED_MAX_RETRIES with a lossy-handoff fallback.
export const TURN_INACTIVITY_ERROR_MARKER = "connection is closed or the subprocess is wedged";
export { INTAKE_ENDED_BEFORE_SEND_MESSAGE };

/**
 * Workflow intake (runTurnV5): a running turn's interruption, for a run that
 * awaits its admission before its initial send: the first Stop, abort or
 * forced settle while the run lives (`aborted` when the Copilot session was
 * aborted), and the wake of the awaited admission.
 */
interface RunInterrupt {
    reason: string | null;
    aborted: boolean;
    wake: ((reason: string) => void) | null;
}

/**
 * Detect a tool call the model emitted as literal text instead of a real
 * tool_use block. Requires both the `<invoke name="...">` opener and a closing
 * `</invoke>` or a `<parameter>` tag so prose that merely mentions the word
 * "invoke" does not trip the guard. Returns the tool name, or null.
 */
function detectTextEmittedToolCall(content: unknown): { toolName: string; rawContent: string } | null {
    if (typeof content !== "string" || content.length === 0) return null;
    const withoutExamples = content.replace(FENCED_CODE_BLOCK_RE, "");
    const nameMatch = withoutExamples.match(TEXT_TOOL_CALL_INVOKE_RE);
    if (!nameMatch) return null;
    if (!TEXT_TOOL_CALL_STRUCTURE_RE.test(withoutExamples)) return null;

    const beforeInvoke = withoutExamples.slice(0, nameMatch.index ?? 0).trim();
    const afterClose = withoutExamples.replace(/[\s\S]*<\/(?:antml:)?invoke\s*>/i, "").trim();
    if (afterClose) return null;

    // Allow the common one-token junk prefix observed from claude-opus-4.8
    // (for example "court\n<invoke ...>") but do not flag explanatory prose,
    // markdown docs, or examples that happen to contain Anthropic XML syntax.
    if (beforeInvoke && beforeInvoke.split(/\s+/).length > 1) return null;

    return { toolName: (nameMatch[1] || "").trim() || "the requested tool", rawContent: content };
}

function buildTextEmittedToolCallCorrection(toolName: string): string {
    const named = toolName && toolName !== "the requested tool" ? `the "${toolName}" tool` : "the intended tool";
    return `[SYSTEM: Tool-call protocol error. Your previous message contained a tool call written as literal text ` +
        `(for example \`<invoke name="${toolName}">\` with <parameter> tags). Text formatted like that is NOT executed — ` +
        `the tool did not run and produced no result, so anything you implied there has NOT actually happened. ` +
        `Come to your senses and actually invoke ${named} now using the real tool-calling mechanism, not text. ` +
        `Do not write <invoke> or <parameter> tags as message content. ` +
        `If you did not actually need a tool this turn, reply with plain prose only and no tool-call markup.]`;
}

function buildRequiredToolCorrection(toolName: string): string {
    return `[SYSTEM: Required-tool contract violation. Your previous response did not invoke the "${toolName}" tool. ` +
        `Claims, estimates, and remembered results do not satisfy this request. Invoke "${toolName}" now using the real ` +
        `tool-calling mechanism, then answer only from its result.]`;
}

function buildModelStepErrorContinuation(): string {
    return `[SYSTEM: Your previous response ended with an upstream model error before producing any output. ` +
        `Continue the task from where you stopped and do not repeat tool calls that already completed.]`;
}

function hasInvokedTool(events: CapturedEvent[], requiredTool: string): boolean {
    return events.some((event) => {
        if (event.eventType !== "tool.execution_start" && event.eventType !== "tool.execution_complete") return false;
        const data = event.data as any;
        const toolName = typeof data?.toolName === "string"
            ? data.toolName
            : typeof data?.name === "string"
                ? data.name
                : "";
        return toolName.trim() === requiredTool;
    });
}

/** Whether the tool that a turn must use did its work. A required schedule must be set. */
function requiredToolDone(turnState: TurnState, events: CapturedEvent[], requiredTool: string): boolean {
    return hasInvokedTool(events, requiredTool)
        && ((requiredTool !== "cron" && requiredTool !== "cron_at") || turnScheduleEffect(turnState.queuedActions) === "set");
}

function failureToolResult(error: unknown) {
    const message = error instanceof Error ? error.message : String(error ?? "Tool failed");
    return {
        textResultForLlm: `Tool failed: ${message}`,
        resultType: "failure",
        error: message,
        toolTelemetry: {},
    };
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
    const effort = String(value || "").trim().toLowerCase();
    return effort === "none" || effort === "minimal" || effort === "low" || effort === "medium"
        || effort === "high" || effort === "xhigh" || effort === "max"
        ? effort
        : undefined;
}

function isBenignPostCompletionQueryError(eventData: any): boolean {
    if (!eventData || typeof eventData !== "object") return false;
    return eventData.errorType === "query"
        && String(eventData.message || "").includes("Cannot read properties of null (reading 'length')");
}

/** The Copilot CLI's error for a model answer with no content (F-C3): "No response was returned. Send your message again to retry." */
function isEmptyAnswerQueryError(eventData: any): boolean {
    if (!eventData || typeof eventData !== "object") return false;
    return eventData.errorType === "query" && /^No response was returned\b/.test(String(eventData.message || ""));
}

/** A skill that `load_skill` can return. */
export interface SkillCatalogEntry {
    name: string;
    description: string;
    prompt: string;
    /** The skill's folder on this worker's disk. */
    dir?: string;
    hasSupportingFiles?: boolean;
    /** The skill's folder as the sandbox sees it: a skill from an attached folder of a session with a sandbox. */
    workspacePath?: string;
}

/**
 * ManagedSession — wraps a CopilotSession and provides the interface
 * that the orchestration calls into (via SessionProxy).
 *
 * Key design decisions:
 *  1. Uses send() + on() internally, never sendAndWait().
 *  2. runTurn() returns a TurnResult to the orchestration — the orchestration
 *     decides what to do with wait/input_required/completed.
 *  3. The session stays alive in memory across runTurn() calls.
 *  4. Abort is cooperative — the orchestration cancels via race, which
 *     triggers abort() on this session.
 *
 * @internal
 */
export class ManagedSession {
    private readonly workflowToolInvocations = new Map<string, { toolName: string; provenance?: WorkflowScriptInvocation; signal: AbortSignal }>();
    /** Completed/capped SDK 2 shell call keys kept across warm turns so lingering background shells stay silent (#471). */
    private readonly completedShellCalls = new Set<string>();
    readonly sessionId: string;
    private copilotSession: CopilotSession;
    private config: ManagedSessionConfig;
    /** Skills the `load_skill` tool may return, by reference from the worker. */
    private skillCatalog: SkillCatalogEntry[] = [];
    // `invocation.facts` for worker-registered tools; set by SessionManager
    // right after construction (it owns the fact store). Null on a worker
    // without one — tools must check.
    private factsAccessor: ToolFactsAccessor | null = null;
    setFactsAccessor(accessor: ToolFactsAccessor | null): void {
        this.factsAccessor = accessor;
    }

    setSkillCatalog(list: Array<{ name: string; description: string; prompt: string; dir?: string; hasSupportingFiles?: boolean }>): void {
        this.skillCatalog = Array.isArray(list) ? list : [];
    }

    /** Section 4.12: the skills this session loaded by path, read again this turn. load_skill by name serves them first. */
    private loadedSkillCatalog: SkillCatalogEntry[] = [];
    setLoadedSkillCatalog(list: SkillCatalogEntry[]): void {
        this.loadedSkillCatalog = Array.isArray(list) ? list : [];
    }

    /**
     * Adopted repo/home skills snapshotted for managed sessions. Served by load_skill({ name })
     * ONLY after loadedSkillCatalog (loaded by path) and skillCatalog (deployment + owner catalog)
     * so a file in a sandbox-writable folder can NEVER shadow a trusted catalog skill (exact or CI).
     */
    private adoptedSkillCatalog: SkillCatalogEntry[] = [];
    setAdoptedSkillCatalog(list: SkillCatalogEntry[]): void {
        this.adoptedSkillCatalog = Array.isArray(list) ? list : [];
    }

    /** Resolve a skill by name in strict trust order: loaded-by-path -> catalog -> adopted repo skills. */
    resolveSkillByName(name: string): SkillCatalogEntry | undefined {
        const lower = name.toLowerCase();
        const trusted = [...this.loadedSkillCatalog, ...this.skillCatalog];
        const fromTrusted = trusted.find((s) => s.name === name)
            ?? trusted.find((s) => s.name.toLowerCase() === lower);
        if (fromTrusted) return fromTrusted;
        return this.adoptedSkillCatalog.find((s) => s.name === name)
            ?? this.adoptedSkillCatalog.find((s) => s.name.toLowerCase() === lower);
    }

    /**
     * Section 4.12: check, read and save one agent or skill file the model
     * named. It must sit in a folder attached for this turn; it is saved
     * relative to its root, so it survives moves.
     */
    private async loadByPath(kind: "agent" | "skill", input: unknown, caller: { signal?: AbortSignal; workflowStep?: string }): Promise<
        | { ok: true; name: string; absolute: string; description: string; body: string }
        | { ok: false; error: string }> {
        const services = this.config.capabilityServices;
        if (!services?.saveWorkspaceLoad) return { ok: false, error: "this session cannot save loaded agents or skills" };
        const busy = await this.busyForLoad();
        if (busy) return { ok: false, error: busy };
        const where = resolveLoadPath(
            input,
            attachedFoldersOf(this.config.workspaceAttach),
            this.config.toolsSandboxManaged?.sandboxOs
                ? { sandboxOs: this.config.toolsSandboxManaged.sandboxOs }
                : undefined,
        );
        if (!where.ok) return { ok: false, error: where.reason };
        const isManaged = this.config.isManagedToolsSandbox === true || Boolean(this.config.toolsSandboxManaged);
        const [read] = await readLoadFiles(
            [{ kind, absolute: where.absolute, folder: where.folder }],
            isManaged
                ? { strictNoFollow: true, windowsCaseCheck: this.config.toolsSandboxManaged?.sandboxOs === "windows", ...loadsFromSandbox(this.config.toolsSandboxManaged?.artifacts?.sandboxFiles, caller) }
                : undefined,
        );
        if (!read?.ok) return { ok: false, error: `cannot load ${where.absolute}: ${read?.reason ?? "unreadable"}` };
        let name: string;
        let description = "";
        let body = "";
        let stored = where.rootRelative;
        if (kind === "agent") {
            const parsed = parseRepoAgentFile(path.basename(where.absolute), read.content);
            if (!parsed.ok) return { ok: false, error: `cannot load ${where.absolute}: ${parsed.reason}` };
            name = parsed.agent.name;
            description = parsed.agent.description;
        } else {
            const parsed = parseSkillFile(path.basename(read.folder ?? ""), read.content);
            if (!parsed.ok) return { ok: false, error: `cannot load ${where.absolute}: ${parsed.reason}` };
            ({ name, description, body } = parsed);
            // A skill is kept as its folder, also when the model named its SKILL.md.
            if (path.posix.basename(stored) === "SKILL.md") stored = path.posix.dirname(stored);
        }
        try {
            await services.saveWorkspaceLoad({ add: { kind, name, root: where.folder.root, path: stored } });
        } catch (error: any) {
            return { ok: false, error: `could not save the load: ${error?.message ?? error}` };
        }
        return { ok: true, name, absolute: where.absolute, description, body };
    }

    /** Section 4.12: drop a loaded agent or skill by name. */
    private async unloadByPath(kind: "agent" | "skill", name: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
        const services = this.config.capabilityServices;
        if (!services?.saveWorkspaceLoad) return { ok: false, error: "this session cannot change loaded agents or skills" };
        if (typeof name !== "string" || !name.trim()) return { ok: false, error: "unload needs the name" };
        const busy = await this.busyForLoad();
        if (busy) return { ok: false, error: busy };
        try {
            await services.saveWorkspaceLoad({ remove: { kind, name: name.trim() } });
            return { ok: true };
        } catch (error: any) {
            return { ok: false, error: String(error?.message ?? error) };
        }
    }

    /**
     * A load or unload changes the agents and skills the CLI is given, so the
     * next turn starts a fresh CLI handle, which stops background tasks.
     * Refused while one runs, as set_session_workspace is (WORKSPACE_BUSY).
     */
    private async busyForLoad(): Promise<string | null> {
        const busy = await this.activeBackgroundTasks().catch(() => []);
        if (busy.length === 0) return null;
        return `WORKSPACE_BUSY: ${busy.length} background task(s) are running (${busy.map((t) => `${t.type} ${t.id}`).join(", ")}). `
            + "Loading or unloading restarts the session's tools at the next turn, which would stop them. Wait for them or stop them first.";
    }
    /** Set for the duration of runTurn(); read by the lock-bypassing stop path. */
    private activeTurn: ActiveTurn | null = null;
    /** The model got the prompt of the turn. */
    private promptSent = false;
    private nativeFeatureRevoked = false;
    /**
     * Review RLR-F4: the turn-boundary fence that enable_workflows shares with native-task admission. Activation closes it
     * before it reads the native tasks and saves the flag; while it is closed the native-task hook admits no task
     * (canAdmitNativeTask). A refused activation opens it again; a successful one leaves it closed until the turn ends (the
     * next runTurn opens it).
     */
    private nativeAdmissionFence: string | null = null;
    /**
     * Review RLR-F4: this turn's parent `task` calls that started and have not completed: an admission in progress (the
     * hook may have let it through before the fence closed, and the CLI may not list its task yet) or a task that runs.
     * Kept from the turn's own tool events; activation refuses while one is open.
     */
    private readonly nativeTaskCallsInFlight = new Set<string>();
    canAdmitNativeTask(): boolean {
        return this.nativeAdmissionFence === null && this.nativeFeatureAllows();
    }
    /** The native-task feature policy alone (the fence aside). */
    private nativeFeatureAllows(): boolean {
        return this.config.nativeSubagents === "sync" && !this.nativeFeatureRevoked
            && (this.config.nativeFeatureAllowed?.() ?? false);
    }
    /** RLR-F4: track a parent `task` call from its start to its completion. */
    private noteNativeTaskCall(eventType: string, data: any): void {
        const id = typeof data?.toolCallId === "string" ? data.toolCallId : "";
        if (!id) return;
        if (eventType === "tool.execution_start" && (data.toolName ?? data.name) === "task") this.nativeTaskCallsInFlight.add(id);
        else if (eventType === "tool.execution_complete") this.nativeTaskCallsInFlight.delete(id);
    }
    /**
     * Workflow real-agent test runs: set once a turn of this
     * session ran under such a test (its bridge intercepts its framework
     * tools), and never cleared, since a session's lineage does not change.
     * While set, the session's permission handler refuses MCP tools
     * (workflowTestPermission): they cannot be intercepted.
     */
    private workflowTestSession = false;
    private workflowDelegationRefusal: string | null = null;
    private workflowToolsClosed = false;
    private workflowToolsGeneration = 0;
    private workflowVisitDecided = false;
    /** Worker-local turn fence; durable timeout/cancel closes it when the Stop reaches this turn. */
    closeWorkflowTools(): void { this.workflowToolsClosed = true; this.workflowToolsGeneration++; }
    resetWorkflowToolsOpen(): void { this.workflowToolsClosed = false; this.workflowVisitDecided = false; this.workflowToolsGeneration++; }
    /**
     * Issue I1: this turn's Workflow visit is decided (its result is recorded). The turn is not stopped; it finishes its reply,
     * and every tool refuses until the session's next turn: the Workflow tools here, the CLI's own tools in the pre-tool hook.
     */
    decideWorkflowVisit(): void {
        this.workflowVisitDecided = true;
        this.closeWorkflowTools();
        this.activeTurnState?.commands?.abort(new EndCommands("The step has reported its result."));
    }
    workflowVisitIsDecided(): boolean { return this.workflowVisitDecided; }
    assertWorkflowToolsOpen(generation = this.workflowToolsGeneration): void {
        if (this.workflowToolsClosed || generation !== this.workflowToolsGeneration) {
            throw new WorkflowToolAuthorityError("Workflow agent visit is no longer available.");
        }
    }
    captureWorkflowToolAdmission(): () => void {
        const generation = this.workflowToolsGeneration;
        this.assertWorkflowToolsOpen(generation);
        return () => this.assertWorkflowToolsOpen(generation);
    }
    private workflowUnavailableTools = new Map<string, string>();
    /** @internal Display causes for requirements omitted by a package's loss, not an authorization grant. */
    setWorkflowUnavailableTools(messages: Map<string, string>): void {
        this.workflowUnavailableTools = messages;
    }
    /** @internal Refreshed by the manager at each open; never serialized as authority. */
    setWorkflowDelegationRefusal(reason: string | null): void {
        this.workflowDelegationRefusal = reason;
    }
    workflowTestSessionActive(): boolean {
        return this.workflowTestSession;
    }
    /** A cached OFF is sticky for this turn, even if the next poll is ON. */
    refreshNativeFeaturePolicy(): void {
        if (this.activeTurn && !this.nativeFeatureAllows()) this.nativeFeatureRevoked = true;
    }
    /** Set only by requestStop(); classifies the turn unwind as "stopped". */
    private stopRequest: { reason: string; requestedAt: number } | null = null;
    /** SDK v2 TranscriptRecovery detected during resume; emitted on the next runTurn. */
    private pendingTranscriptRecovery: {
        plannedBackupPath: string;
        invalidLineNumbers: number[];
        sessionStartMoved: boolean;
    } | null = null;
    /** Active turn callback for synthetic diagnostic events (e.g. tool.execution_failure_hook). */
    private activeTurnEmitDiagnostic: ((eventType: string, data: Record<string, unknown>) => void) | null = null;
    /** Active turn store-backed gate for SDK v2 onAgentStop workflow reminders. */
    private activeTurnWorkflowStopGate: (() => Promise<string | null>) | null = null;

    setPendingTranscriptRecovery(recovery: {
        plannedBackupPath: string;
        invalidLineNumbers: number[];
        sessionStartMoved: boolean;
    } | null): void {
        this.pendingTranscriptRecovery = recovery;
    }

    emitDiagnosticEvent(eventType: string, data: Record<string, unknown>): void {
        this.activeTurnEmitDiagnostic?.(eventType, data);
    }

    async shouldBlockWorkflowAgentStop(): Promise<string | null> {
        return (await this.activeTurnWorkflowStopGate?.()) ?? null;
    }
    /**
     * Workflow intake (runTurnV5): the running turn's interruption (RunInterrupt), read before its initial send. Null between runs.
     */
    private runInterrupt: RunInterrupt | null = null;
    /** Resolver for the current turn's completion promise — hang escalation hook. */
    private settleTurnResolver: (() => void) | null = null;
    /** Rejecter for the current turn's completion promise — failTurn(). */
    private settleTurnRejecter: ((err: unknown) => void) | null = null;
    /** Session turn control: the running turn's send gate and steers (null without turn control). */
    private steer: SteerTurnState | null = null;
    /**
     * Turn control: the previous run was settled early by assistant.idle
     * { aborted } after a Stop, so its session.idle may still arrive. The
     * next run ignores a session.idle that comes before its own user.message
     * or assistant.turn_start.
     */
    private staleIdlePending = false;
    /**
     * Review RT-F1: a model run aborted after a turn-control admission failure did not settle within the bound (its idle
     * did not come, or a steer send stayed in flight). The activity reads it (takeUnsettledRun) and drops this warm
     * session before it commits the snapshot or reuses the session.
     */
    private unsettledRun = false;
    /** How many runs (runTurn calls) this handle started: a lock-bypassing Stop acts only on the run it saw (review R2-2). */
    private runGeneration = 0;
    /**
     * Issue 329: the runtime process this session's client ran on when the
     * session was opened. A running turn settles as soon as that runtime
     * exits, and a session whose runtime exited is never reused.
     */
    private runtimeWatch: CopilotRuntimeWatch | null = null;
    /**
     * Issue 385: this session's running shells, as last listed while its runtime ran. A tool shell runs in its own
     * session and outlives its runtime, and its scope can be bound only while the runtime still sits between it and
     * this process (shellProcessScope). So the list is kept current while the runtime runs, for a kill after it died.
     */
    private knownShells: ListedShell[] = [];
    private knownShellLabels = new Map<string, { id: string; description: string }>();
    private cancelTaskHooks: { onFirstList?: (ids: Set<string>) => void; onEnded?: (task: TurnHoldingTask) => void } | null = null;
    private shellListing = false;
    private shellListAgain = false;
    /** The last listing failed, so knownShells may miss a shell started since. */
    private shellListFailed = false;
    /** A listing finished while the runtime ran, so an empty knownShells means no shell was running then. */
    private shellsListed = false;
    private stopListingShells: (() => void) | null = null;
    private stopWatchingShellsExit: (() => void) | null = null;
    private onLostRuntimeShells: ((shells: LostRuntimeShells, exit: CopilotRuntimeExit, kill: LostRuntimeShellsKill) => void) | undefined;
    /** The exit's kill left shells for this handle's teardown, and no kill has run since: destroy() runs it. */
    private lostShellsLeft = false;
    /**
     * Review C10-1, C11-1: the shells a worker shutdown's own list found, by task (listedShellTask), as that list bound
     * them. Its kill after the stop tries only those bindings, so an exit heard before that kill leaves it only the
     * shells it covers (shutdownKillCovers).
     */
    private shutdownShells: ReadonlyMap<string, ListedShell> | null = null;

    constructor(
        sessionId: string,
        copilotSession: CopilotSession,
        config: ManagedSessionConfig,
    ) {
        this.sessionId = sessionId;
        this.copilotSession = copilotSession;
        this.config = config;
    }

    /**
     * System tool definitions for session creation.
     * These are registered at createSession time so the LLM sees them.
     * Handlers are placeholder stubs — real handlers are set per-turn in runTurn().
     *
     * `agentIdentity` selects the bundles only some agents carry. A tool
     * declaration is resident context on every turn of every session that
     * carries it, so the ten provider budget tools go to the two Token
     * Manager agents and nobody else. Omitting it declares the tools every
     * session gets.
     */
    static systemToolDefs(opts?: { agentIdentity?: string | null; workspaceTools?: boolean; signals?: boolean; sdkVersion?: CopilotSdkVersion }): Tool<any>[] {
        const waitTool = defineTool("wait", {
            // Defensive override: the Copilot SDK ships built-in tools named
            // `wait` in some configurations (e.g. the desktop-automation MCP
            // server). PilotSwarm's `wait` is the durable-timer version and
            // must always win in our worker.
            overridesBuiltInTool: true,
            description: DEFAULT_WAIT_TOOL_DESCRIPTION,
            parameters: {
                type: "object",
                properties: {
                    seconds: { type: "number", description: "How long to wait in seconds" },
                    reason: { type: "string", description: "Why you're waiting" },
                    preserveWorkerAffinity: {
                        type: "boolean",
                        description:
                            "Set true when the work you are waiting on is tied to this worker's local state " +
                            "(for example a local process, file, or socket) and you want PilotSwarm to " +
                            "preserve the current worker affinity across a durable wait.",
                    },
                    material: {
                        type: "boolean",
                        description:
                            "Only when you have a PARENT session: set true if this wait carries a finding the parent " +
                            "must see now (a blocker, an escalation, a result it is waiting on). A plain wait is a " +
                            "heartbeat and does not wake the parent; it hears from you at your next completion or its " +
                            "own next schedule.",
                    },
                },
                required: ["seconds"],
            },
            handler: async () => "stub",
        });

        const waitOnWorkerTool = defineTool("wait_on_worker", {
            description:
                "Durably wait while preserving the current worker affinity when possible. " +
                "Use this when the thing you are waiting on is tied to worker-local state " +
                "(for example a local process, file, socket, or in-memory store on this worker). " +
                "This is equivalent to wait(..., preserveWorkerAffinity=true), but more reliable " +
                "because you do not need to set the flag yourself.",
            parameters: {
                type: "object",
                properties: {
                    seconds: { type: "number", description: "How long to wait in seconds" },
                    reason: { type: "string", description: "Why you're waiting on worker-local state" },
                },
                required: ["seconds"],
            },
            handler: async () => "stub",
        });

        const waitForSignalTool = defineTool("wait_for_signal", {
            description:
                "Durably park this session until one of the named external signals arrives, with an optional timeout. " +
                "Omit timeout_seconds to wait indefinitely without polling or model turns. " +
                "If a matching signal is already buffered, it is consumed immediately in FIFO order. " +
                "User input interrupts the wait for one turn and automatically re-arms with the original deadline unless cancelled via action='cancel'.",
            parameters: {
                type: "object",
                properties: {
                    action: {
                        type: "string",
                        enum: ["wait", "cancel"],
                        description: "Default 'wait'. Pass 'cancel' to cancel an active or interrupted signal wait.",
                    },
                    names: {
                        type: "array",
                        items: { type: "string" },
                        description: "1 to 8 signal names matching /^[a-z0-9_-]{1,64}$/. Required unless action='cancel'.",
                    },
                    timeout_seconds: {
                        type: "number",
                        description: "Optional timeout in seconds (1..86400). Omit for an indefinite durable wait.",
                    },
                    reason: {
                        type: "string",
                        description: "Human-readable reason displayed in session status while waiting.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const waitForAnyTool = defineTool("wait_for_any", {
            description:
                "Explicit first-winner durable race among named external signals, user input, optional timeout, and Stop/cancel. " +
                "Deterministic replay precedence: Stop/cancel > accepted user input > matching signal > timeout. " +
                "Returns one typed winner and tombstones losing timers while keeping unconsumed signals buffered.",
            parameters: {
                type: "object",
                properties: {
                    action: {
                        type: "string",
                        enum: ["wait", "cancel"],
                        description: "Default 'wait'. Pass 'cancel' to cancel an active race.",
                    },
                    names: {
                        type: "array",
                        items: { type: "string" },
                        description: "1 to 8 signal names matching /^[a-z0-9_-]{1,64}$/. Required unless action='cancel'.",
                    },
                    timeout_seconds: {
                        type: "number",
                        description: "Optional timeout in seconds (1..86400). Omit for an indefinite race.",
                    },
                    reason: {
                        type: "string",
                        description: "Human-readable reason displayed while racing.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const createSignalWebhookTool = defineTool("create_signal_webhook", {
            description:
                "Mint a revocable capability webhook URL bound to one signal name on this session. " +
                "External services can POST JSON to the returned URL to raise that signal. " +
                "The raw capability URL is returned once and never stored in plaintext or transcripts.",
            parameters: {
                type: "object",
                properties: {
                    signal_name: {
                        type: "string",
                        description: "Signal name matching /^[a-z0-9_-]{1,64}$/.",
                    },
                    label: {
                        type: "string",
                        description: "Optional human-readable label (for example 'GitHub Actions deploy hook').",
                    },
                    expires_in_seconds: {
                        type: "number",
                        description: "Optional expiry in seconds (default 30 days, max 90 days).",
                    },
                    max_uses: {
                        type: "number",
                        description: "Optional maximum number of accepted deliveries (omit for unlimited).",
                    },
                    wake: {
                        type: "boolean",
                        description: "Default false. When true, arriving deliveries wake the session even without an active wait.",
                    },
                },
                required: ["signal_name"],
            },
            handler: async () => "stub",
        });

        const cronTool = defineTool("cron", {
            description:
                "Declare a recurring durable schedule owned by the orchestration. " +
                "Use this for independent periodic monitoring, external polling, and scheduled digests so you do NOT need to call wait() at the end of every turn. " +
                "Do not use cron solely to poll sub-agent status; qualifying child updates wake the parent according to contract.wakeOn. " +
                "Use this when you should keep pursuing a goal autonomously until it is done. " +
                "If it is genuinely ambiguous whether the task should become an ongoing recurring workflow, clarify that intent before setting cron. " +
                "Set or update the schedule with seconds + reason. Cancel it with action='cancel'. " +
                "Minimum interval is 15 seconds.",
            parameters: {
                type: "object",
                properties: {
                    seconds: {
                        type: "number",
                        description: "Interval between recurring wake-ups in seconds (minimum 15).",
                    },
                    reason: {
                        type: "string",
                        description: "What to do on each wake-up. Required when setting a schedule.",
                    },
                    action: {
                        type: "string",
                        enum: ["cancel"],
                        description: "Use action='cancel' to clear the active recurring schedule.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const cronAtTool = defineTool("cron_at", {
            description:
                "Declare a recurring wall-clock schedule owned by the orchestration. " +
                "Use this for calendar-anchored work like 'run nightly at 02:00 UTC' or 'fire Mondays at 09:00 America/New_York'. " +
                "Do NOT implement wall-clock schedules by polling every N minutes with cron(seconds=...) and checking the clock - that wastes tokens and turns. " +
                "For fixed-interval work like 'every 60 seconds', keep using cron(seconds, reason). " +
                "Recurrence is inferred from the fields you provide: minute (hourly), minute+hour (daily), minute+hour+day_of_week (weekly), minute+hour+day_of_month (monthly). " +
                "Pass max_fires=1 for a single one-shot scheduled-at-time action. " +
                "Cancel with action='cancel'.",
            parameters: {
                type: "object",
                properties: {
                    minute: { type: "number", description: "Wall-clock minute 0-59. Required when setting a schedule." },
                    hour: { type: "number", description: "Wall-clock hour 0-23. Omit for hourly recurrence." },
                    day_of_week: { type: "number", description: "0-6 with Sunday=0. Weekly recurrence; requires hour. Cannot combine with day_of_month." },
                    day_of_month: { type: "number", description: "1-31. Monthly recurrence; requires hour. Months without that day are skipped (no 'last day' semantics in v1)." },
                    tz: { type: "string", description: "IANA timezone (required). Examples: 'UTC', 'America/Los_Angeles'." },
                    max_fires: { type: "number", description: "Optional positive integer cap on total fires. Use 1 for a one-shot scheduled action." },
                    reason: { type: "string", description: "What to do on each wake-up. Required when setting a schedule." },
                    action: { type: "string", enum: ["cancel"], description: "Use action='cancel' to clear the active recurring schedule (works for either cron or cron_at)." },
                },
            },
            handler: async () => "stub",
        });

        const askUserTool = defineTool("ask_user", {
            // Defensive override: the Copilot SDK exposes an `ask_user` MCP
            // prompt and may surface it as a built-in tool in some configs.
            // PilotSwarm's `ask_user` routes through the durable orchestration
            // (so the request survives worker restarts) and must always win.
            overridesBuiltInTool: true,
            description:
                "Ask the user a question and wait for their response. " +
                "Use this when you need clarification or user input before proceeding.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The question to ask the user" },
                    choices: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional list of choices for the user",
                    },
                    allowFreeform: {
                        type: "boolean",
                        description: "Whether to allow freeform text input (default: true)",
                    },
                },
                required: ["question"],
            },
            handler: async () => "stub",
        });

        const reportCycleTool = defineTool("report_cycle", {
            description:
                "Report the outcome of the current recurring cron/cron_at watcher cycle when something material happened. " +
                "Use status='material' when the parent should be notified, and status='blocked' when the cycle found a blocker or failure that needs parent attention. " +
                "On an uneventful cycle, prefer NOT calling this tool at all — just end the turn silently; status='quiet' is accepted but unnecessary. " +
                "This tool does not end the turn; after calling it, finish normally. It is ignored outside recurring watcher cycles.",
            parameters: {
                type: "object",
                properties: {
                    status: { type: "string", enum: ["quiet", "material", "blocked"], description: "Whether this recurring cycle was quiet or should wake the parent." },
                    summary: { type: "string", description: "Optional concise machine-readable summary of the cycle outcome." },
                    deltas: { type: "array", items: { type: "string" }, description: "Optional concrete changes found this cycle." },
                },
                required: ["status"],
            },
            handler: async () => "stub",
        });

        const listModelsTool = defineTool("list_available_models", {
            description:
                "List all available LLM models across all configured providers. " +
                "Returns each model's exact qualified name (provider:model), description, and cost tier. " +
                "Also returns this session's current configured provider, model, and reasoning effort for the current turn. " +
                "This output is the authoritative source for model selection. " +
                "Use this when choosing the best model for a sub-agent task, or when the user asks about available models. " +
                "If you plan to pass spawn_agent(model=...), you must choose an exact provider:model value from this list and must not invent or shorten names. " +
                "Models may also list supported reasoning efforts; pass spawn_agent(reasoning_effort=...) only with one of those listed values. " +
                "Models also list supported context tiers; use spawn_agent(context_tier=...) to override inherited context when switching models. " +
                "When choosing a model for a sub-agent, prefer lower-cost models for simple tasks " +
                "and higher-cost models for complex reasoning tasks.",
            parameters: {
                type: "object",
                properties: {},
            },
            handler: async () => "stub",
        });

        const setSessionModelTool = defineTool("set_session_model", {
            description:
                "Switch this session's model for the next turn boundary. " +
                "Call list_available_models first and pass an exact provider:model value returned there. " +
                "A model change ends the current turn; the runtime continues on the selected model. " +
                "Or pass only title to rename and lock this session without ending the turn. " +
                "An empty title unlocks the current title without changing its text. Named-agent prefixes are kept. " +
                "Title changes are refused for system and Workflow sessions, including Workflow agent children. At least one of model or title is required.",
            parameters: {
                type: "object",
                properties: {
                    model: { type: "string", description: "Exact provider:model value from list_available_models." },
                    title: { type: "string", description: "New locked session title, or an empty string to unlock its current text. Title-only does not end the turn." },
                    reasoning_effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], description: "Optional reasoning effort supported by the selected model." },
                    context_tier: { type: "string", enum: ["default", "long_context"], description: "Optional context-window tier supported by the selected model. Omit to keep a compatible current tier; a tier-less model clears it for the runtime-preferred tier." },
                },
            },
            handler: async () => "stub",
        });

        // Declaration stubs for the regeneration tools. Real per-turn handlers
        // (with controlBridge wiring) are set in runTurn()'s systemToolsForTurn;
        // these mirror their schemas so the declarations reach the CLI server via
        // sessionConfig.tools — without them the LLM never sees the tools.
        const regenerateContextTool = defineTool("regenerate_context", {
            ...(opts?.sdkVersion === "v2" ? { isTerminal: true } : {}),
            description:
                "Regenerate YOUR OWN context: your transcript is archived, distilled into a resume "
                + "package, and your working memory is rebuilt fresh from it at the next turn boundary. "
                + "Durable state (facts, artifacts, children, schedule, chat history) is untouched; "
                + "workspace files are dropped (the package maps how to recreate them). Use when "
                + "context_health reads degraded, or you notice yourself losing track of earlier work. "
                + "Rate-limited (once per epoch, 6h cooldown). Finish the current step FIRST — this ends the turn.",
            parameters: {
                type: "object",
                properties: {
                    handoff: {
                        type: "string",
                        description:
                            "Your own statement of what matters right now: mission, in-flight work, "
                            + "commitments, pitfalls. This is a HINT to the distiller (cross-checked "
                            + "against the transcript), max 4000 chars.",
                    },
                    instructions: {
                        type: "string",
                        description:
                            "Optional distilling instructions — HOW to distill (e.g. 'preserve every SQL "
                            + "snippet verbatim', 'drop the debugging tangents'). Max 4000 chars.",
                    },
                },
                required: ["handoff"],
            },
            handler: async () => "stub",
        });

        const regenerateAgentTool = defineTool("regenerate_agent", {
            description:
                "Regenerate a DIRECT child agent's context in place (its transcript is archived, "
                + "distilled, and rebuilt) while it keeps its identity, queue, facts, and its link to you. "
                + "Prefer this over killing and respawning a degraded long-running child. Applies at the "
                + "child's next turn boundary; per-child rate limits apply.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The child session id (raw UUID or session-<uuid>)." },
                    handoff: { type: "string", description: "Optional hint to the child's distiller about what the child should stay focused on (max 4000 chars)." },
                    instructions: { type: "string", description: "Optional distilling instructions — HOW to distill the child's transcript (max 4000 chars)." },
                },
                required: ["agent_id"],
            },
            handler: async () => "stub",
        });

        const sendSessionMessageTool = defineTool("send_session_message", {
            description:
                "Send an auditable asynchronous request to another PilotSwarm session. Use list_sessions first to find the target session id. " +
                "Set expects_response=true when you need an answer back. The target must answer with reply_session_message; its normal chat transcript is not the response channel.",
            parameters: {
                type: "object",
                properties: {
                    session_id: { type: "string", description: "Target session id." },
                    subject: { type: "string", description: "Short request subject." },
                    body: { type: "string", description: "Request body, concise and self-contained." },
                    reason: { type: "string", enum: ["help", "guidance", "fact-request", "status-request", "handoff"], description: "Optional request reason." },
                    expects_response: { type: "boolean", description: "Whether a response is expected." },
                    expires_at: { type: "string", description: "Optional ISO timestamp after which the request is stale." },
                },
                required: ["session_id", "subject", "body"],
            },
            handler: async () => "stub",
        });

        const replySessionMessageTool = defineTool("reply_session_message", {
            description:
                "Reply to a cross-session request previously received from another PilotSwarm session. " +
                "Use this whenever a [SESSION_MESSAGE ... expects_response=true] prompt asks you for an answer. " +
                "Do not only write the answer in your own chat; the sender receives it only if this tool is called.",
            parameters: {
                type: "object",
                properties: {
                    request_id: { type: "string", description: "Request id being answered." },
                    session_id: { type: "string", description: "Session id that should receive the reply." },
                    verdict: { type: "string", enum: ["answered", "declined", "blocked", "stale"], description: "Reply outcome." },
                    body: { type: "string", description: "Reply body." },
                },
                required: ["request_id", "session_id", "body"],
            },
            handler: async () => "stub",
        });

        const showArtifactTool = defineTool("show_artifact", SHOW_ARTIFACT_TOOL_SPEC);
        const drawCanvasTool = defineTool("draw_canvas", DRAW_CANVAS_TOOL_SPEC);
        const updateCanvasTool = defineTool("update_canvas", UPDATE_CANVAS_TOOL_SPEC);
        const readCanvasTool = defineTool("read_canvas", READ_CANVAS_TOOL_SPEC);
        const showCanvasTool = defineTool("show_canvas", SHOW_CANVAS_TOOL_SPEC);
        const canvasKvTool = defineTool("canvas_kv", CANVAS_KV_TOOL_SPEC);
        const publishCanvasAppTool = defineTool("publish_canvas_app", PUBLISH_CANVAS_APP_TOOL_SPEC);
        const findCanvasAppTool = defineTool("find_canvas_app", FIND_CANVAS_APP_TOOL_SPEC);
        const loadSkillTool = defineTool("load_skill", opts?.workspaceTools ? LOAD_SKILL_WITH_PATH_TOOL_SPEC : LOAD_SKILL_TOOL_SPEC);

        return [waitTool, waitOnWorkerTool, ...(opts?.signals ? [waitForSignalTool, waitForAnyTool, createSignalWebhookTool] : []), cronTool, cronAtTool, askUserTool, reportCycleTool, listModelsTool, setSessionModelTool, regenerateContextTool, regenerateAgentTool, sendSessionMessageTool, replySessionMessageTool, showArtifactTool, drawCanvasTool, updateCanvasTool, readCanvasTool, showCanvasTool, canvasKvTool, publishCanvasAppTool, findCanvasAppTool, loadSkillTool, ...capabilityToolDeclarations(),
            ...(holdsProviderTools(opts?.agentIdentity) ? providerToolDefs() : []),
            // Session workspaces: only for a session that has a workspace or
            // whose agent lists set_session_workspace. Every other session keeps
            // its tool list byte for byte (test C1).
            ...(opts?.workspaceTools ? [
                defineTool("set_session_workspace", { ...SET_SESSION_WORKSPACE_TOOL_SPEC, handler: async () => "stub" }),
                defineTool("get_session_workspace", { ...GET_SESSION_WORKSPACE_TOOL_SPEC, handler: async () => "stub" }),
                defineTool("load_agent", { ...LOAD_AGENT_TOOL_SPEC, handler: async () => "stub" }),
            ] : [])];
    }

    /**
     * Sub-agent tool definitions.
     * These are the LLM-visible tools for spawning and managing sub-agents.
     * Like wait/ask_user, handlers are stubs — real handlers set per-turn in runTurn().
     */
    static subAgentToolDefs(opts?: { toolComposition?: boolean; workspaceTools?: boolean; workflowMilestone?: boolean; workflowAgentChild?: boolean; workflowInsideWorkflow?: boolean;
        workflowContext?: WorkflowContextMode; workflowOnDemand?: boolean }): Tool<any>[] {
        const spawnAgentTool = defineTool("spawn_agent", {
            description: opts?.toolComposition ? DURABLE_COMPOSITION_SPAWN_DESCRIPTION : DURABLE_SPAWN_DESCRIPTION,
            parameters: {
                type: "object",
                properties: {
                    ...(opts?.workspaceTools && opts.workflowInsideWorkflow !== true ? { workspace: SPAWN_WORKSPACE_PARAMETER } : {}),
                    agent_name: {
                        type: "string",
                        description: opts?.toolComposition
                            ? "Name of a known user-creatable agent to spawn. Its declared tools and startup requirement load automatically. Its default grant is none; opt in to a parent capability grant. Do not override system_message. Worker-managed system agents are not valid here."
                            : "Name of a known user-creatable agent to spawn (from ps_list_agents). The agent's instructions, tools, and startup requirement are loaded automatically. Optionally pass task for a specific assignment; otherwise its initial prompt is used. Do not override system_message or tool_names. Worker-managed system agents are not valid here.",
                    },
                    task: {
                        type: "string",
                        description: "The assignment for the child, whether named or custom. This becomes its first prompt while a named agent retains its instructions, tools, and startup requirement. Required for custom agents; optional for named agents, whose initial prompt is the default.",
                    },
                    model: {
                        type: "string",
                        description: "Optional exact provider:model override from list_available_models (e.g. 'anthropic:claude-sonnet-4-6'). Do not invent or shorten model names. If omitted, inherits parent's model.",
                    },
                    reasoning_effort: {
                        type: "string",
                        enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
                        description: "Optional reasoning effort override for the sub-agent. Call list_available_models first and use only a reasoning value listed for the selected model. If omitted, inherits the parent's reasoning effort.",
                    },
                    context_tier: {
                        type: "string",
                        enum: ["default", "long_context"],
                        description: "Optional context-window tier for the child. If omitted, inherits the parent tier. When changing model, use a supported context tier from list_available_models; pass default for a model that only supports default context.",
                    },
                    system_message: {
                        type: "string",
                        description: "Optional custom system message for the sub-agent. If omitted, inherits the parent's system message.",
                    },
                    ...(opts?.toolComposition ? { grant: TOOL_GRANT_PARAMETER, tools: TOOL_CEILING_PARAMETER } : {}),
                    tool_names: {
                        type: "array",
                        items: { type: "string" },
                        description: opts?.toolComposition
                            ? "Deprecated. Keeps the previous tool-name selection for custom agents. Cannot be combined with grant or tools."
                            : "Optional list of tool names the sub-agent should have access to. If omitted, inherits the parent's tools.",
                    },
                    title: {
                        type: "string",
                        description: "Optional session title for the spawned sub-agent. Omit it to let the agent definition or later title summarization decide the name.",
                    },
                    lock_title: {
                        type: "boolean",
                        description: "Keep the title instead of replacing it with a summary. Defaults to true when title is supplied, false otherwise.",
                    },
                    contract: {
                        type: "object",
                        description: "Optional named argument on spawn_agent; no separate contract tool exists. Example: contract={purpose:'Market scan',successCriteria:['answer with source-backed summary'],expectedFacts:[{key:'result/market-scan',required:true}],expectedArtifacts:[],validationMode:'warn',wakeOn:'material_change'}. Set wakeOn to 'any' for every update or 'material_change' (default) to suppress no-op heartbeats. For finite delegated work, use 'material_change': an ordinary final reply leaves the child alive and idle, so validate its outputs and then call complete_agent. Reserve 'completion' for actual terminal lifecycle outcomes such as explicit completion, cancellation, failure, or a blocked verdict. Qualifying updates wake the parent automatically; no parent polling timer is required.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const messageAgentTool = defineTool("message_agent", {
            description:
                "Send a message to a running sub-agent. " +
                "By default the message is enqueued as a prompt for the sub-agent's next turn; deliver \"now\" steers it into the running turn.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    message: { type: "string", description: "The message to send to the sub-agent" },
                    contract_patch: { type: "object", description: "Optional structured patch to the child contract for follow-up work. Use 'wakeOn' here to update the parent wake policy for this child mid-flight (e.g. quiet a chatty watcher with wakeOn='material_change' or wake it up with 'any')." },
                    deliver: MESSAGE_AGENT_DELIVER_SCHEMA,
                },
                required: ["agent_id", "message"],
            },
            handler: async () => "stub",
        });

        const checkAgentsTool = defineTool("check_agents", {
            description:
                "Check the current status and latest output of your RUNNING sub-agents (spawned with spawn_agent). " +
                "Returns each sub-agent's ID, task, status (running/completed/failed), and result — in full for children that changed since your last call, one roster line for the rest (pass full=true for everything; Output is capped at 1,000 chars, use read_agent_events for a complete result). " +
                "This is an on-demand snapshot, not a scheduling primitive; do not schedule wait or cron solely to call check_agents. " +
                "This is NOT the same as ps_list_agents — ps_list_agents shows available agent blueprints, check_agents shows your live sub-agent instances.",
            parameters: {
                type: "object",
                properties: {
                    full: {
                        type: "boolean",
                        description: "Return every child in full. Default (false): children unchanged since your last check_agents call are one roster line each.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const waitForAgentsTool = defineTool("wait_for_agents", {
            description:
                "Block until one or more sub-agents complete. " +
                "Returns the final results of the completed agents. " +
                "If no agent_ids are specified, waits for ALL active sub-agents.",
            parameters: {
                type: "object",
                properties: {
                    agent_ids: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional list of specific agent IDs to wait for. If omitted, waits for all.",
                    },
                },
            },
            handler: async () => "stub",
        });

        const listSessionsTool = defineTool("list_sessions", {
            description:
                "List all active sessions in the system. " +
                "Returns each session's ID, title, owner, status, parent, iteration count, and creation and last-update timestamps in UTC (ISO 8601), or unknown when unavailable. " +
                "Use Created to identify new sessions and Updated to identify recent activity; an update does not mean a session is new. Use this to discover other running sessions or find sibling agents. " +
                "Leave owner filters unset for normal discovery and system-session checks; only set them when the user explicitly asks to scope by owner, user, system, or unowned sessions.",
            parameters: {
                type: "object",
                properties: {
                    include_system: {
                        type: "boolean",
                        description: "Include system sessions. Default false.",
                    },
                    owner_query: {
                        type: "string",
                        description: "Optional substring match across owner display name, email, subject, or provider. Not for session titles or agent names.",
                    },
                    owner_kind: {
                        type: "string",
                        enum: ["user", "system", "unowned"],
                        description: "Optional owner bucket filter. Use only when explicitly requested.",
                    },
                    query: { type: "string", description: "Optional text search over title, agent id, owner, and summary fields." },
                    session_id: { type: "string", description: "Optional exact session id lookup." },
                    agent_id: { type: "string", description: "Optional exact named-agent id filter." },
                    state: { type: "string", description: "Optional lifecycle state filter." },
                    parent_session_id: { type: "string", description: "Optional direct parent session id filter." },
                    group_id: { type: "string", description: "Optional group id filter. Groups are each viewer's private organization and in-session listings carry no viewer placement, so sessions typically show no group here; the literal string 'null' matches sessions without a visible group." },
                    include_children: { type: "boolean", description: "Include child sessions. Default false." },
                    updated_since: { type: "string", description: "Optional ISO timestamp; include sessions updated since this time." },
                    limit: { type: "number", description: "Maximum rows to return. Default 50, max 100." },
                },
            },
            handler: async () => "stub",
        });

        // On a turn of session orchestration 1.0.83 (a workflow request turn; session-manager passes workflowMilestone
        // and workflowAgentChild from the turn's config), the model is declared what the turn's handlers take (R26): the
        // workflow tools' milestone descriptions and respond_session_request, and, for an agent state's own child,
        // complete_workflow_node. Every other turn's declarations are unchanged.
        const workflowMilestone = opts?.workflowMilestone === true;
        // Workflow test mode is hidden unless the deployment flag is on (spec 16): the declarations then name stop only.
        const workflowSpecs = { milestone: workflowMilestone, testMode: workflowTestModeFromEnv() };
        const updateWorkflowTool = defineTool("update_workflow", {
            ...updateWorkflowToolSpec(workflowSpecs), handler: async () => "stub",
        });
        const readWorkflowTool = defineTool("read_workflow", {
            ...readWorkflowToolSpec(workflowSpecs), handler: async () => "stub",
        });
        const sendWorkflowInputTool = defineTool("send_workflow_input", { ...SEND_WORKFLOW_INPUT_TOOL_SPEC, handler: async () => "stub" });
        // Stage 2.1: the session's definitions, with revisions (definition-tool.ts).
        // Every turn's host runs a Workflow test, a frozen 1.0.82 turn's included.
        const workflowDefinitionTool = defineTool(WORKFLOW_DEFINITION_TOOL, {
            ...workflowDefinitionToolSpec({ milestone: workflowMilestone }), handler: async () => "stub",
        });
        const respondSessionRequestTools = workflowMilestone
            ? [defineTool(RESPOND_SESSION_REQUEST_TOOL, { ...RESPOND_SESSION_REQUEST_TOOL_SPEC, handler: async () => "stub" })] : [];
        const completeWorkflowNodeTools = opts?.workflowAgentChild === true
            ? [
                defineTool(COMPLETE_WORKFLOW_NODE_TOOL, { ...COMPLETE_WORKFLOW_NODE_TOOL_SPEC, handler: async () => "stub" }),
                defineTool(WORKFLOW_CHILD_WORKFLOWS_TOOL, { ...CHILD_WORKFLOWS_TOOL_SPEC, handler: async () => "stub" }),
            ] : [];
        // Issue #570 (Option A): sessions inside a Workflow are declared workflow_definition and update_workflow for their
        // own Workflows (enclosing/ancestor Workflows stay read-only via authorizeWorkflowAccess; depth and child budget still
        // apply). spawn_workflow stays undeclared; its turn handler remains for stale calls.
        const definitionTools = [workflowDefinitionTool, updateWorkflowTool];
        // Workflows on demand (owner 2026-11-08T16:55Z): while they are off in the session it is declared enable_workflows
        // instead of the Workflow tools; `none` declares neither. The CLI refuses a call of a tool it was not declared, so a
        // handler alone answers nothing: a session whose Workflows are on demand (`workflowOnDemand`) keeps enable_workflows
        // declared once they are on, whose call is answered "already on" (not a Failed row).
        const context = opts?.workflowContext ?? "on";
        const enableWorkflowsOn = context === "on" && opts?.workflowOnDemand === true
            ? [defineTool(ENABLE_WORKFLOWS_TOOL, { ...ENABLE_WORKFLOWS_ON_TOOL_SPEC, handler: async () => "stub" })] : [];
        const workflowTools = context === "on"
            ? [...definitionTools, readWorkflowTool, sendWorkflowInputTool, ...respondSessionRequestTools, ...completeWorkflowNodeTools, ...enableWorkflowsOn]
            : context === "off" ? [defineTool(ENABLE_WORKFLOWS_TOOL, { ...ENABLE_WORKFLOWS_TOOL_SPEC, handler: async () => "stub" })] : [];

        return [spawnAgentTool, ...workflowTools, messageAgentTool, checkAgentsTool, waitForAgentsTool, listSessionsTool,
            ...ManagedSession._childManagementToolDefs()];
    }

    /**
     * Child management tool definitions (complete, cancel, stop turn, delete).
     * Separated for clarity but included in subAgentToolDefs().
     */
    static _childManagementToolDefs(): Tool<any>[] {
        const completeAgentTool = defineTool("complete_agent", {
            description:
                "Gracefully complete a running sub-agent. " +
                "Sends a /done command to the sub-agent, causing it to finish and send its final result back. " +
                "Use this when a sub-agent has accomplished its task and should stop.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    result: {
                        ...CHILD_SESSION_RESULT_SCHEMA,
                        description: "Optional structured completion result. Declare produced facts in factsWritten and artifacts in artifactsWritten so child contracts can validate references.",
                    },
                },
                required: ["agent_id"],
            },
            handler: async () => "stub",
        });

        const cancelAgentTool = defineTool("cancel_agent", {
            description:
                "Gracefully cancel a running sub-agent. " +
                "Sends a cancel signal to the sub-agent so it can cascade cancellation to its own descendants and stop cleanly. " +
                "Optionally provide a reason for the cancellation.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    reason: { type: "string", description: "Optional reason for cancellation" },
                    partial_result: {
                        ...CHILD_SESSION_RESULT_SCHEMA,
                        description: "Optional structured partial result. Declare produced facts in factsWritten and artifacts in artifactsWritten so child contracts can validate references.",
                    },
                },
                required: ["agent_id"],
            },
            handler: async () => "stub",
        });

        const deleteAgentTool = defineTool("delete_agent", {
            description:
                "Gracefully delete a sub-agent entirely. " +
                "The sub-agent first follows the cancellation route for any live descendants, then deletes itself when the subtree is terminal. " +
                "ONLY works for sub-agents spawned and tracked by THIS current session via spawn_agent. " +
                "Use this only to clean up your own spawned sub-agents you no longer need.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    reason: { type: "string", description: "Optional reason for deletion" },
                },
                required: ["agent_id"],
            },
            handler: async () => "stub",
        });

        const stopAgentTurnTool = defineTool("stop_agent_turn", {
            description: STOP_AGENT_TURN_DESCRIPTION,
            parameters: STOP_AGENT_TURN_PARAMETERS,
            handler: async () => "stub",
        });

        return [completeAgentTool, cancelAgentTool, stopAgentTurnTool, deleteAgentTool];
    }

    /**
     * Run one LLM turn.
     *
     * The wait tool is injected automatically. If the LLM calls wait()
     * with seconds > waitThreshold, we abort the session and return
     * a "wait" result so the orchestration can schedule a durable timer.
     *
     * Similarly, if onUserInputRequest fires, we abort and return
     * "input_required" so the orchestration can wait for the user's answer.
     *
     * Stop classification: a user stop (requestStop → abort) reclassifies the
     * unwind as `{ type: "stopped" }` regardless of how the inner turn settled
     * — checked BEFORE pendingActions so a stop that races a wait()/ask_user
     * control-tool abort wins instead of being swallowed into a durable timer,
     * and applied to error unwinds so a forced settle/disconnect is not
     * misclassified as a retryable error.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunOk, RunErr, RunStop, RunDead
    async runTurn(prompt: string, opts?: TurnOptions): Promise<TurnResult> {
        this.nativeFeatureRevoked = false;
        this.nativeAdmissionFence = null;
        this.nativeTaskCallsInFlight.clear();
        this.runGeneration += 1;
        this.promptSent = false;
        this.activeTurn = { turnIndex: opts?.turnIndex ?? -1, startedAt: Date.now(), ...(opts?.turnName ? { turnName: opts.turnName } : {}),
            mayAct: () => opts?.mayStillSend?.() !== false };
        const interrupt: RunInterrupt = { reason: null, aborted: false, wake: null };
        this.runInterrupt = interrupt;
        const binding = opts?.turnControl ?? null;
        const steer = binding ? new SteerTurnState() : null;
        this.steer = steer;
        // Workflow intake (runTurnV5; review of c1bda7a2, W2): a run's steers are sends too, refused once its activity may
        // no longer send. Review SF-3 (#382): so are every turn's steers once its activity was cancelled (mayStillSend).
        const intakeEligible = opts?.intakeAdmission?.eligible ?? null;
        const mayStillSend = opts?.mayStillSend ?? null;
        const sendable = intakeEligible === null && mayStillSend === null ? null
            : () => (intakeEligible === null || intakeEligible() !== false) && (mayStillSend === null || mayStillSend() !== false);
        if (binding && steer) binding.attach(this.steerPort(steer, sendable));
        let result: TurnResult | undefined;
        let turnError: unknown;
        let failed = false;
        // Review S2/S3: the loss that ended the turn, decided once (with typed evidence) when the turn failed.
        let lostBy: string | null = null;
        try {
            // Issue 329: nothing native runs on after its runtime exited, and its closed connection cannot be asked.
            const runtimeAlive = (): boolean => !this.runtimeWatch?.exit();
            try {
                // Also retire native tasks restored from an interrupted worker.
                if (this.config.nativeSubagents === "sync" && runtimeAlive()) await settleNativeSubagents(this.copilotSession);
                result = await this._runTurnInner(prompt, opts);
            } catch (err) {
                failed = true;
                turnError = err;
            }
            // Cleanup failures must escape stop/error classification: the
            // activity cannot commit a snapshot with native work still live.
            // Review S2 (Option A): a settle that fails because the runtime's
            // connection is gone does not change a result the turn already
            // had (its runtime's death ended the native agents with it), so
            // the same exit is classified the same way whether it lands
            // before, during or after the settle. Without a result, the loss
            // is the turn's outcome. Any other settle failure escapes.
            if (this.config.nativeSubagents === "sync" && runtimeAlive()) {
                try {
                    await settleNativeSubagents(this.copilotSession, {
                        rejectRunning: result?.type === "completed" && !this.stopRequest,
                    });
                } catch (err) {
                    const lost = await this.transportLossOf(err);
                    if (!lost) {
                        if (this.stopRequest && this.activeTurn) await this.endSandboxCommandsOfTurn(this.activeTurn);
                        throw err;
                    }
                    if (!result) {
                        failed = true;
                        turnError ??= err;
                        lostBy = lost;
                    }
                }
            }
            // A stop can arrive DURING cleanup. Classify only after it settles.
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunStop
            if (this.stopRequest) {
                if (this.activeTurn) await this.endSandboxCommandsOfTurn(this.activeTurn);
                return {
                    type: "stopped",
                    reason: this.stopRequest.reason,
                    ...(this.promptSent ? {} : { notRun: true as const }),
                    ...((result as any)?.events ? { events: (result as any).events } : {}),
                };
            }
            // Issue 329: a turn that failed because its runtime connection was lost is a retryable transport loss,
            // never an activity failure (review S3: also when stdio closed before the process's exit event).
            if (failed) {
                const lost = lostBy ?? await this.transportLossOf(turnError);
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunDead
                if (lost) return { type: "error", message: lost, transportLoss: true };
                throw turnError;
            }
            return result!.type === "error" && !this.promptSent ? { ...result!, notRun: true } : result!;
        } finally {
            this.activeTurn = null;
            this.stopRequest = null;
            if (this.runInterrupt === interrupt) this.runInterrupt = null;
            this.settleTurnResolver = null;
            this.settleTurnRejecter = null;
            if (steer) {
                steer.ended = true;
                steer.gate = "closed";
            }
            if (this.steer === steer) this.steer = null;
            binding?.detach();
        }
    }

    // ── Session turn control: the send gate (design 4.6) ─────────

    /** Close the running turn's send gate, if it has one (Stop, abort, forced settle, failure, idle). */
    private closeSteerGate(): void {
        if (this.steer) this.steer.gate = "closed";
    }

    /**
     * The send-gate port of one controlled run. Every call is bound to `steer`:
     * once that run ended, or another run started, the gate reads closed, a
     * send is refused and a failure reaches no turn. `sendable`, when given,
     * must also allow each steer at its send.
     */
    private steerPort(steer: SteerTurnState, sendable: (() => boolean) | null = null): import("./turn-control.js").TurnControlSessionPort {
        const current = () => this.steer === steer && !steer.ended;
        return {
            gate: () => (current() ? steer.gate : "closed"),
            close: () => { steer.gate = "closed"; },
            sendSteer: (text, onConfirmed) => this.sendSteerOn(steer, text, onConfirmed, sendable),
            failTurn: (err) => {
                if (!current()) return;
                steer.gate = "closed";
                try { this.settleTurnRejecter?.(err); } catch {}
            },
        };
    }

    /**
     * Send a steer into the running turn with mode "immediate". The watch for
     * its user.message is armed before the send, because the event can come
     * before send() resolves. `onConfirmed` runs once, when the run confirms
     * the steer. A send that throws fails the turn (the caller's chain does).
     * A send that resolves after its run ended confirms nothing.
     */
    private async sendSteerOn(steer: SteerTurnState, text: string, onConfirmed: (messageId: string) => void,
        sendable: (() => boolean) | null = null): Promise<void> {
        if (this.steer !== steer || steer.ended || steer.gate !== "open" || (sendable !== null && !sendable())) {
            throw new Error("The steer gate is not open");
        }
        steer.inFlight += 1;
        steer.sends += 1;
        const turnSignal = this.activeTurnState?.commands?.signal;
        let messageId: string;
        try {
            messageId = await this.copilotSession.send({ prompt: text, mode: "immediate" } as any);
        } finally {
            steer.inFlight -= 1;
        }
        if (steer.ended) return;
        // A send can return after a Stop, when the next turn runs: only this steer's own turn is asked.
        if (this.steer === steer && turnSignal) this.moveSandboxCallsToBackground(turnSignal);
        // Compare SDK event order, not RPC completion time: confirmation and
        // its following idle can both precede the send result.
        steer.recordSent(messageId, onConfirmed);
    }

    /** Review RT-F1: whether the last run aborted after a turn-control failure did not settle; reading clears it. */
    takeUnsettledRun(): boolean {
        const unsettled = this.unsettledRun;
        this.unsettledRun = false;
        return unsettled;
    }

    /** A Stop settled the running turn by force (its idle never came): its activity drops this handle (review R2-2). */
    markRunUnsettled(): void {
        this.unsettledRun = true;
    }

    /** How many runs this handle started (review R2-2). */
    getRunGeneration(): number {
        return this.runGeneration;
    }

    /**
     * Issue 329: watch the runtime process this session runs on (SessionManager binds it when it opens the session).
     * Issue 385: `onLostRuntimeShells` hears what the exit did to this session's listed shells.
     */
    bindRuntimeWatch(
        watch: CopilotRuntimeWatch,
        onLostRuntimeShells?: (shells: LostRuntimeShells, exit: CopilotRuntimeExit, kill: LostRuntimeShellsKill) => void,
    ): void {
        this.runtimeWatch = watch;
        this.onLostRuntimeShells = onLostRuntimeShells;
        // Issue 385: the CLI sends this when a shell starts (sync or background) or ends, also between turns.
        if (watch.bound && !watch.exit() && !this.stopListingShells) {
            this.stopListingShells = (this.copilotSession as any).on("session.background_tasks_changed", () => this.listKnownShells());
            // The exit kills the shells, or leaves them to this handle's next kill, before the manager hears of it, so no
            // retry runs beside it.
            this.stopWatchingShellsExit = watch.onExit((exit) => this.endShellsOfLostRuntime(exit));
        }
    }

    /** Issue 385: shells are listed while the runtime runs and this handle is open, except on Windows. */
    private listingShells(): boolean {
        return !this.runtimeLost && this.stopListingShells !== null
            && (this.processHost ?? defaultProcessHost()).platform !== "win32";
    }

    /** Issue 385: list this session's running shells again (knownShells). One listing runs at a time. */
    private listKnownShells(): void {
        if (this.shellListing) {
            this.shellListAgain = true;
            return;
        }
        this.shellListing = true;
        void (async () => {
            try {
                do {
                    this.shellListAgain = false;
                    if (!this.listingShells()) return;
                    let shells: ListedShell[];
                    try {
                        shells = await this.listBackgroundShells(this.knownShells);
                    } catch {
                        this.shellListFailed = true; // keep the last list
                        continue;
                    }
                    // Review T3a: a list answered after the runtime exited binds nothing; the exit ended the last one.
                    if (!this.listingShells()) return;
                    this.knownShells = shells;
                    this.pruneKnownShellLabels();
                    this.shellListFailed = false;
                    this.shellsListed = true;
                } while (this.shellListAgain);
            } catch {
                // never rejects
            } finally {
                this.shellListing = false;
            }
        })();
    }

    /**
     * Issue 385: once this session's runtime has exited, SIGKILL the shells it last listed while the runtime ran, and
     * what is left of their scopes (killListedShellsEach). The CLI that would cancel them is gone. A shell whose kill
     * could not be confirmed stays listed for the next teardown, with the processes below it that could not be read or
     * signalled (ListedShell.pending). Nothing is read or signalled after `deadline` (host.now() ms). With `retryLater`
     * (another kill follows, for every shell or for those it returns true for), a process table that cannot be read in
     * full signals nothing for those shells. Null while the runtime runs.
     */
    killShellsOfLostRuntime({ deadline, retryLater }: Pick<ListedShellsKillOptions, "deadline" | "retryLater"> = {}): LostRuntimeShells | null {
        if (!this.runtimeLost) return null;
        this.lostShellsLeft = false;
        const stale = this.shellListFailed || this.shellListing;
        const { shells, results } = this.killListedKnownShells({ deadline, retryLater });
        const deferred = results.filter((result) => result.deferred).length;
        return {
            tracked: shells.length,
            ended: results.filter((result) => result.killed).length,
            unbound: shells.filter((shell) => !shell.identity && !shell.scope).length,
            unconfirmed: this.knownShells.length,
            ...(deferred > 0 ? { deferred } : {}),
            stale,
            listed: this.shellsListed,
        };
    }

    /**
     * Issue 478: SIGKILL the shells last listed while the runtime ran, pruning the confirmed kills from the list. The
     * lost-runtime kill above and the turn-loss teardown share this path, so a shell the CLI cannot or did not cancel
     * dies the same way on the worker that owns it.
     */
    private killListedKnownShells(opts: Pick<ListedShellsKillOptions, "deadline" | "retryLater">): { shells: ListedShell[]; results: ListedShellKill[] } {
        const shells = this.knownShells;
        const results = killListedShellsEach(shells, { host: this.processHost, ...opts });
        this.knownShells = shells.flatMap((shell, i) => {
            if (results[i].confirmed) return [];
            const { pending: _, ...kept } = shell;
            return [results[i].pending ? { ...kept, pending: results[i].pending } : kept];
        });
        return { shells, results };
    }

    /**
     * Issue 385: the runtime exited (requested or not): end its shells and report once, also when the kill threw. While
     * this handle is open, its teardown or a worker shutdown kills again, so this kill waits for a process table it can
     * read in full (retryLater); destroy() runs that kill if no teardown did. Once a worker shutdown has listed the
     * shells it kills after its stop, only the shells whose every process and scope that kill tries wait for it; any
     * other shell is killed as far as the table can be read (review C10-1, C11-1). `atExit` false: destroy() runs it,
     * until its `deadline`.
     */
    private endShellsOfLostRuntime(exit: CopilotRuntimeExit, { atExit = true, deadline }: { atExit?: boolean; deadline?: number } = {}): void {
        if (atExit) this.stopWatchingShellsExit = null;
        const open = this.stopListingShells !== null;
        const ownedByShutdown = this.shutdownShells;
        const retryLater = open && ownedByShutdown
            ? (shell: ListedShell) => shutdownKillCovers(ownedByShutdown.get(listedShellTask(shell)), shell)
            : open;
        let shells: LostRuntimeShells | null;
        try {
            shells = this.killShellsOfLostRuntime({ deadline, retryLater });
        } catch (error) {
            const kept = this.knownShells;
            shells = {
                tracked: kept.length,
                ended: 0,
                unbound: kept.filter((shell) => !shell.identity && !shell.scope).length,
                unconfirmed: kept.length,
                stale: this.shellListFailed || this.shellListing,
                listed: this.shellsListed,
                error,
            };
        }
        if (!shells) return;
        this.lostShellsLeft = open && this.knownShells.length > 0;
        try { this.onLostRuntimeShells?.(shells, exit, { atExit, retryLater: open }); } catch {}
    }

    /**
     * Issue 385 (review C10-1, C11-1): a worker shutdown listed and bound these shells before its stop, and its own kill
     * tries them after it. An exit heard before that kill leaves it only the shells these bindings cover.
     */
    shutdownListedShells(shells: ReadonlyArray<ListedShell>): void {
        this.shutdownShells = new Map(shells.map((shell) => [listedShellTask(shell), shell] as const));
    }

    /** Issue 385: a teardown's cancel ended this session's shells while its runtime ran. */
    shellsCancelled(): void {
        this.knownShells = [];
        this.knownShellLabels?.clear();
        this.lostShellsLeft = false;
        if (!this.stopListingShells) this.stopShellsExitWatch();
    }
    private pruneKnownShellLabels(): void {
        if (!this.knownShellLabels) return;
        const active = new Set(this.knownShells.map((s) => listedShellTask(s)));
        for (const k of this.knownShellLabels.keys()) if (!active.has(k)) this.knownShellLabels.delete(k);
    }

    /** Issue 385: the shells last listed while the runtime ran (a shutdown's fallback when its own list fails). */
    listedShells(): ListedShell[] {
        return [...this.knownShells];
    }

    private stopShellsExitWatch(): void {
        this.stopWatchingShellsExit?.();
        this.stopWatchingShellsExit = null;
    }

    /** Issue 329: this session's runtime process exited, so the session can never run again. */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunDead, Open
    get runtimeLost(): boolean {
        return Boolean(this.runtimeWatch?.exit());
    }

    /** Issue 329 (review S1): this session's runtime exit, waiting up to `ms` for it; null for an unwatched runtime. */
    private runtimeExitWithin(ms: number): Promise<CopilotRuntimeExit | null> {
        const watch = this.runtimeWatch;
        if (!watch?.bound) return Promise.resolve(null);
        const exited = watch.exit();
        if (exited) return Promise.resolve(exited);
        return new Promise((resolve) => {
            let settled = false;
            let off: (() => void) | null = null;
            const finish = (exit: CopilotRuntimeExit | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                off?.();
                resolve(exit);
            };
            const timer = setTimeout(() => finish(null), ms);
            timer.unref?.();
            off = watch.onExit(finish);
            if (settled) off();
        });
    }

    /**
     * Issue 329 (review S1/S3): the message of a turn error that is a transport loss, or null. The evidence is typed
     * first: the runtime's recorded exit, the monitor's own marker, or an exit within RUNTIME_EXIT_GRACE_MS (stdio can
     * close, rejecting requests, before the process's exit event). The SDK's disconnect wording is the fallback for a
     * thrown error, because its disconnect errors carry no type. A `session.error` event never reaches here: it is the
     * model or provider reporting a failure on a live connection.
     */
    private async transportLossOf(err: unknown): Promise<string | null> {
        const exited = this.runtimeWatch?.exit() ?? null;
        if (exited) return copilotRuntimeExitMessage(exited);
        const message = err instanceof Error ? err.message : String(err ?? "");
        if (message.includes(COPILOT_RUNTIME_EXIT_MARKER)) return message;
        const exit = await this.runtimeExitWithin(RUNTIME_EXIT_GRACE_MS);
        if (exit) return copilotRuntimeExitMessage(exit);
        return isCopilotTransportLossMessage(message) ? message : null;
    }

    /**
     * Review RT-F1: after a turn-control admission failure fails the host turn (a retryable error), the model run it was
     * waiting on must not outlive it. Abort it WITHOUT the user-stopped marker (the result stays an error, never stopped),
     * stop the turn's background tasks as a timeout does, then wait, bounded, for the run's idle (session.idle, or an
     * aborted assistant.idle) and for every steer send still in flight. A run that does not settle in time is reported
     * unsettled, so the activity drops this warm session before the snapshot is committed or the session reused.
     */
    private async quiesceAfterControlFailure(steer: SteerTurnState | null): Promise<void> {
        let idle = false;
        let abortedIdleOnly = false;
        const offs: Array<(() => void) | undefined> = [
            (this.copilotSession as any).on("session.idle", (event: any) => {
                if (isNativeChildEvent(event)) return;
                idle = true;
                abortedIdleOnly = false;
            }) as (() => void) | undefined,
            (this.copilotSession as any).on("assistant.idle", (event: any) => {
                if (isNativeChildEvent(event) || event.data?.aborted !== true || idle) return;
                idle = true;
                abortedIdleOnly = true;
            }) as (() => void) | undefined,
        ];
        try {
            this.closeSteerGate();
            try { await this.copilotSession.abort(); } catch {}
            if (this.config.workspaceAttach) {
                try { await this.cancelBackgroundTasks({ rounds: 3 }); } catch {}
            }
            const deadline = Date.now() + (this.config.controlFailureQuiesceMs ?? CONTROL_FAILURE_QUIESCE_MS);
            while ((!idle || (steer?.inFlight ?? 0) > 0) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        } finally {
            for (const off of offs) { try { off?.(); } catch {} }
        }
        if (!idle || (steer?.inFlight ?? 0) > 0) this.unsettledRun = true;
        // Settled on an aborted assistant.idle only: its session.idle may still come; the next run ignores it.
        else if (abortedIdleOnly) this.staleIdlePending = true;
    }

    /** The in-flight turn, if any. Read by the lock-bypassing stop path. */
    getActiveTurn(): ActiveTurn | null {
        return this.activeTurn;
    }

    /** The `turn_id` of the turn's sandbox calls: its name, or its number for a turn of an older orchestration. */
    private sandboxTurnId({ turnIndex, turnName }: Pick<ActiveTurn, "turnIndex" | "turnName">): string {
        return turnName ?? `${this.config.toolsSandboxManaged?.transcriptEpoch ?? 0}.${turnIndex}`;
    }

    /** The name of the running turn in its sandbox commands, or null: no sandbox, or no turn. */
    activeSandboxTurnId(): string | null {
        return this.config.toolsSandboxManaged && this.activeTurn ? this.sandboxTurnId(this.activeTurn) : null;
    }

    hasToolsSandbox(): boolean {
        return Boolean(this.config.toolsSandboxManaged);
    }

    /**
     * Ends the commands that this turn started in the sandbox, those of all its attempts: after a Stop, at the time limit, and
     * after the report of a Workflow step. So the next message, or the next attempt, does not meet them. Never throws.
     *
     * A turn that has no channel to the sandbox takes it, if this worker still has the session (`mayAct`).
     */
    async endSandboxCommandsOfTurn({ signal, mayAct = () => true, ...turn }: Omit<ActiveTurn, "startedAt">): Promise<void> {
        try {
            const { left = [] } = await this.config.toolsSandboxManaged?.endCommandsOfTurn?.({ turnId: this.sandboxTurnId(turn),
                ...(signal ? { signal } : {}), mayAct }) ?? {};
            if (left.length > 0 && mayAct()) throw new Error(`${left.length} command(s) may still run`);
        } catch (err) {
            console.warn(`[ManagedSession] ${this.sessionId}: could not end the sandbox commands of a turn: ${String((err as Error)?.message ?? err)}`);
        }
    }

    /**
     * Mark the in-flight turn as user-stopped so its unwind classifies as
     * `stopped`. Returns the active turn info, or null when no turn is
     * running. Does NOT abort by itself — callers pair this with abort().
     */
    requestStop(reason: string): { turnIndex: number } | null {
        if (!this.activeTurn) return null;
        // Never send a steer after a Stop or an abort (spike cell C5b).
        this.closeSteerGate();
        this.stopRequest = { reason, requestedAt: Date.now() };
        this.noteRunInterrupted(reason, false);
        return { turnIndex: this.activeTurn.turnIndex };
    }

    /**
     * Workflow intake (runTurnV5): record that the running turn was stopped,
     * aborted or settled by force, and wake the admission it may await, so
     * it never sends after that (exposure protocol revision 2, section 4).
     */
    private noteRunInterrupted(reason: string, aborted: boolean): void {
        const stop = this.activeTurnState?.stop;
        try {
            if (this.config.workflowAgentChild) this.closeWorkflowTools();
            const interrupt = this.runInterrupt;
            if (interrupt === null) return;
            interrupt.reason ??= reason;
            if (aborted) interrupt.aborted = true;
            interrupt.wake?.(interrupt.reason);
        } finally {
            // Tools in flight hear of the interruption last, after the turn's own state records it.
            if (stop && !stop.signal.aborted) stop.abort(aborted ? new DOMException(reason, "AbortError") : new EndCommands(reason));
        }
    }

    /**
     * Hang escalation: resolve the current turn's completion promise directly.
     * runTurn() settles only on the SDK's `session.idle` event; if a wedged
     * stream never fires it, this forces the unwind without depending on any
     * further SDK behavior. Pair with requestStop() so the unwind classifies
     * as `stopped`. Returns false when no turn is in flight.
     */
    forceSettleTurn(reason: string): boolean {
        if (!this.activeTurn) return false;
        this.closeSteerGate();
        if (!this.stopRequest) this.stopRequest = { reason, requestedAt: Date.now() };
        this.noteRunInterrupted(reason, false);
        try { this.settleTurnResolver?.(); } catch {}
        return true;
    }

    /**
     * Workflow intake (runTurnV5; exposure protocol revision 2, section 4):
     * await the carried items' admission, raced with the run's guards (a
     * guard's rejection propagates: the run's own timeout or watchdog
     * handling ends it) and with its interruption. An interruption, a failed
     * admission (not retryable when it says so) or an answer that is neither
     * `include` nor `omit` ends the run with nothing sent. The admission's
     * signal is aborted once the run no longer waits for it, so a late answer
     * leads to no send.
     */
    private async awaitIntakeAdmission(intake: NonNullable<TurnOptions["intakeAdmission"]>, guards: Promise<void>[])
        : Promise<{ kind: "include" | "omit" } | { kind: "ended"; result: TurnResult }> {
        const interrupt = this.runInterrupt;
        const controller = new AbortController();
        let wake: (reason: string) => void = () => {};
        const interrupted = new Promise<string>((resolve) => { wake = resolve; });
        if (interrupt) {
            interrupt.wake = wake;
            if (interrupt.reason !== null) wake(interrupt.reason);
        }
        let admission: Promise<unknown>;
        try {
            admission = Promise.resolve(intake.admit(controller.signal));
        } catch (err) {
            admission = Promise.reject(err);
        }
        try {
            const raced = await Promise.race([
                admission.then(
                    (decision) => ({ kind: "decided" as const, decision }),
                    (error: unknown) => ({ kind: "failed" as const, error }),
                ),
                interrupted.then((reason) => ({ kind: "interrupted" as const, reason })),
                ...guards.map((guard) => guard.then(() => ({ kind: "guard" as const }))),
            ]);
            if (raced.kind === "interrupted" || raced.kind === "guard") {
                // An abort may leave a session.idle behind for no run: the next run ignores one that comes before its own work.
                if (interrupt?.aborted) this.staleIdlePending = true;
                return {
                    kind: "ended",
                    result: this.stopRequest
                        ? { type: "stopped", reason: this.stopRequest.reason }
                        : { type: "error", message: INTAKE_ENDED_BEFORE_SEND_MESSAGE } as TurnResult,
                };
            }
            if (raced.kind === "failed") {
                const error = raced.error as { message?: unknown; retryable?: unknown } | null | undefined;
                const message = typeof error?.message === "string" ? error.message : String(raced.error);
                return {
                    kind: "ended",
                    result: { type: "error", message, ...(error?.retryable === false ? { retryable: false } : {}) } as TurnResult,
                };
            }
            if (raced.decision === "include" || raced.decision === "omit") return { kind: raced.decision };
            return {
                kind: "ended",
                result: {
                    type: "error", retryable: false,
                    message: `Workflow intake admission answered ${JSON.stringify(raced.decision) ?? String(raced.decision)}, not include or omit.`,
                } as TurnResult,
            };
        } finally {
            controller.abort();
            if (interrupt && interrupt.wake === wake) interrupt.wake = null;
        }
    }

    /**
     * Owner decision Q2 (review D2): ask the step reminder's gate (TurnOptions.stepReminder), raced with the run's guards
     * (a guard's rejection propagates: the run's own timeout or watchdog handling ends the turn) and with its
     * interruption (a Stop, an abort or a forced settle). The reminder to send, or null: when the gate refuses or fails
     * (traced; the turn stands), or the run was interrupted first. A late answer of the gate is ignored.
     */
    private async awaitStepReminderGate(gate: NonNullable<TurnOptions["stepReminder"]>, input: { scheduleCancelled: boolean },
        guards: Promise<void>[], trace?: (message: string) => void): Promise<{ stateId: string; n: number; max: number; cycle?: string;
            requiredTools?: string[]; missingTools?: string[] } | null> {
        const interrupt = this.runInterrupt;
        let wake: (reason: string) => void = () => {};
        const interrupted = new Promise<string>((resolve) => { wake = resolve; });
        if (interrupt) {
            interrupt.wake = wake;
            if (interrupt.reason !== null) wake(interrupt.reason);
        }
        let check: Promise<Awaited<ReturnType<typeof gate.check>>>;
        try {
            check = Promise.resolve(gate.check(input));
        } catch (err) {
            check = Promise.reject(err);
        }
        try {
            const raced = await Promise.race([
                check.then(
                    (verdict) => ({ kind: "decided" as const, verdict }),
                    (error: unknown) => ({ kind: "failed" as const, error }),
                ),
                interrupted.then((reason) => ({ kind: "interrupted" as const, reason })),
                ...guards.map((guard) => guard.then(() => ({ kind: "guard" as const }))),
            ]);
            if (raced.kind === "interrupted" || raced.kind === "guard") {
                trace?.(`[runTurn] session=${this.sessionId} no step reminder: the turn ended while its gate was asked`);
                return null;
            }
            if (raced.kind === "failed") {
                // Adversarial review R2-RT-3: the error's text sanitized as every workflow failure's is, before it is traced.
                trace?.(`[runTurn] session=${this.sessionId} the step reminder's check failed; no reminder: `
                    + `${sanitizeWorkflowErrorText(raced.error) || "no reason was given"}`);
                return null;
            }
            if (!raced.verdict.remind) {
                trace?.(`[runTurn] session=${this.sessionId} no step reminder: ${raced.verdict.reason}`);
                return null;
            }
            // session: continue: the open cycle's node execution id, which the reminder names (owner decision agent-node-continue-20261106).
            return { stateId: raced.verdict.stateId, n: raced.verdict.n, max: raced.verdict.max,
                requiredTools: raced.verdict.requiredTools, missingTools: raced.verdict.missingTools,
                ...(raced.verdict.cycle ? { cycle: raced.verdict.cycle } : {}) };
        } finally {
            if (interrupt && interrupt.wake === wake) interrupt.wake = null;
        }
    }

    private async _runTurnInner(prompt: string, opts?: TurnOptions): Promise<TurnResult> {
        const stop = new AbortController();
        const commands = new AbortController();
        stop.signal.addEventListener("abort", () => commands.abort(stop.signal.reason), { once: true });
        const turnState: TurnState = {
            pendingActions: [],
            queuedActions: [],
            session: this.copilotSession,
            waitThreshold: this.config.waitThreshold ?? 30,
            stop,
            commands,
            modelRun: randomUUID(),
            toolCallCounts: opts?.toolCallCounts ?? new Map(),
        };
        this.activeTurnState = turnState;
        if (this.activeTurn) this.activeTurn.signal = commands.signal;
        if (opts?.controlToolBridge?.workflowTestToolCall) this.workflowTestSession = true;
        try {
            return await this._runTurnWithState(prompt, turnState, opts);
        } finally {
            if (this.activeTurnState === turnState) this.activeTurnState = null;
            if (!turnState.stop?.signal.aborted) turnState.stop?.abort(new DOMException("The turn ended.", "AbortError"));
        }
    }

    private buildToolHandlers(turnState: TurnState, opts?: TurnOptions, workflowTools = false): Tool<any>[] {
        // Review S5 (#376): each bridge call runs in this turn's context, so the bridge stops its remaining steps once
        // the turn has ended (control-bridge-fence.ts).
        const controlBridge = fenceControlBridge(opts?.controlToolBridge, turnState.stop?.signal);

        const boundaryBlockedAfterAwait = (toolName: string) => {
            if (hasTerminalTurnBoundary(turnState)) return failureToolResult(blockedAfterTurnBoundary(toolName));
            if (this.stopRequest || this.runInterrupt?.reason != null || turnState.stop?.signal.aborted || opts?.mayStillSend?.() === false) {
                return failureToolResult(`${toolName} was not executed because this turn is ending.`);
            }
            return null;
        };
        const refuseIfBackgroundTaskHoldsTurn = async (toolName: string) => {
            const tasks = await this.probeTurnHoldingTasks(WAIT_TASK_PROBE_TIMEOUT_MS, (why) => {
                opts?.trace?.(`[runTurn] session=${this.sessionId} ${toolName} task probe ${why}; accepting ${toolName} as today`);
            });
            return tasks && tasks.length > 0 ? failureToolResult(buildWaitBackgroundRefusal(toolName, tasks, this.processHost?.now() ?? Date.now())) : null;
        };

        // Build system tools (wait tool + ask_user tool)
        const waitTool = defineTool("wait", {
            // Keep in sync with systemToolDefs() — defensive override.
            overridesBuiltInTool: true,
            description: DEFAULT_WAIT_TOOL_DESCRIPTION,
            parameters: {
                type: "object",
                properties: {
                    seconds: { type: "number", description: "How long to wait in seconds" },
                    reason: { type: "string", description: "Why you're waiting" },
                    preserveWorkerAffinity: {
                        type: "boolean",
                        description:
                            "Set true when the work you are waiting on is tied to this worker's local state " +
                            "(for example a local process, file, or socket) and you want PilotSwarm to " +
                            "preserve the current worker affinity across a durable wait.",
                    },
                    material: {
                        type: "boolean",
                        description:
                            "Only when you have a PARENT session: set true if this wait carries a finding the parent " +
                            "must see now (a blocker, an escalation, a result it is waiting on). A plain wait is a " +
                            "heartbeat and does not wake the parent; it hears from you at your next completion or its " +
                            "own next schedule.",
                    },
                },
                required: ["seconds"],
            },
            handler: async (args: { seconds: number; reason?: string; preserveWorkerAffinity?: boolean; material?: boolean }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("wait");
                const refusal = controlBridge?.workflowScheduleDeadline
                    ? await workflowScheduleRefusal(controlBridge.workflowScheduleDeadline, { seconds: args.seconds }) : null;
                if (refusal) return refusal;
                const reason = args.reason ?? "unspecified";
                if (args.seconds <= turnState.waitThreshold) {
                    await new Promise(r => setTimeout(r, args.seconds * 1000));
                    return `Waited for ${args.seconds} seconds. The wait is complete, you may continue.`;
                }
                const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn("wait")) ?? boundaryBlockedAfterAwait("wait");
                if (bgRefusal) return bgRefusal;
                if (opts?.onEvent) {
                    try {
                        opts.onEvent({
                            eventType: "session.wait_started",
                            data: {
                                seconds: args.seconds,
                                reason,
                                preserveWorkerAffinity: args.preserveWorkerAffinity ?? false,
                            },
                        });
                    } catch {}
                }
                turnState.pendingActions.push({
                    type: "wait",
                    seconds: args.seconds,
                    reason,
                    preserveWorkerAffinity: args.preserveWorkerAffinity ?? false,
                    ...(args.material === true ? { material: true } : {}),
                });
                return acknowledgeTurnBoundary("wait");
            },
        });

        const reportCycleTool = defineTool("report_cycle", {
            description:
                "Report the outcome of the current recurring cron/cron_at watcher cycle when something material happened. " +
                "Use status='material' when the parent should be notified, and status='blocked' when the cycle found a blocker or failure that needs parent attention. " +
                "On an uneventful cycle, prefer NOT calling this tool at all — just end the turn silently; status='quiet' is accepted but unnecessary. " +
                "This tool does not end the turn; after calling it, finish normally. It is ignored outside recurring watcher cycles.",
            parameters: {
                type: "object",
                properties: {
                    status: {
                        type: "string",
                        enum: ["quiet", "material", "blocked"],
                        description: "Whether this recurring cycle was quiet or should wake the parent.",
                    },
                    summary: {
                        type: "string",
                        description: "Optional concise machine-readable summary of the cycle outcome.",
                    },
                    deltas: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional concrete changes found this cycle.",
                    },
                },
                required: ["status"],
            },
            handler: async (args: { status: "quiet" | "material" | "blocked"; summary?: string; deltas?: string[] }) => {
                if (!opts?.cycleOrigin) {
                    return JSON.stringify({ ok: true, ignored: true, reason: "not_a_recurring_cycle" });
                }
                const status = args.status;
                if (status !== "quiet" && status !== "material" && status !== "blocked") {
                    return "Error: report_cycle status must be one of quiet, material, or blocked.";
                }
                turnState.cycleReport = {
                    status,
                    ...(typeof args.summary === "string" && args.summary.trim() ? { summary: args.summary.trim() } : {}),
                    ...(Array.isArray(args.deltas) ? { deltas: args.deltas.filter((delta) => typeof delta === "string" && delta.trim()).map((delta) => delta.trim()) } : {}),
                };
                return JSON.stringify({ ok: true, status });
            },
        });

        const waitOnWorkerTool = defineTool("wait_on_worker", {
            description:
                "Durably wait while preserving the current worker affinity when possible. " +
                "Use this when the thing you are waiting on is tied to worker-local state " +
                "(for example a local process, file, socket, or in-memory store on this worker). " +
                "This is equivalent to wait(..., preserveWorkerAffinity=true), but more reliable " +
                "because you do not need to set the flag yourself.",
            parameters: {
                type: "object",
                properties: {
                    seconds: { type: "number", description: "How long to wait in seconds" },
                    reason: { type: "string", description: "Why you're waiting on worker-local state" },
                },
                required: ["seconds"],
            },
            handler: async (args: { seconds: number; reason?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("wait_on_worker");
                const refusal = controlBridge?.workflowScheduleDeadline
                    ? await workflowScheduleRefusal(controlBridge.workflowScheduleDeadline, { seconds: args.seconds }) : null;
                if (refusal) return refusal;
                const reason = args.reason ?? "unspecified";
                if (args.seconds <= turnState.waitThreshold) {
                    await new Promise(r => setTimeout(r, args.seconds * 1000));
                    return `Waited for ${args.seconds} seconds on the current worker. The wait is complete, you may continue.`;
                }
                const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn("wait_on_worker")) ?? boundaryBlockedAfterAwait("wait_on_worker");
                if (bgRefusal) return bgRefusal;
                if (opts?.onEvent) {
                    try {
                        opts.onEvent({
                            eventType: "session.wait_started",
                            data: {
                                seconds: args.seconds,
                                reason,
                                preserveWorkerAffinity: true,
                            },
                        });
                    } catch {}
                }
                turnState.pendingActions.push({
                    type: "wait",
                    seconds: args.seconds,
                    reason,
                    preserveWorkerAffinity: true,
                });
                return acknowledgeTurnBoundary("wait_on_worker");
            },
        });

        const handleSignalWaitCall = async (
            mode: "signal" | "any",
            toolName: "wait_for_signal" | "wait_for_any",
            args: { action?: "wait" | "cancel"; names?: string[]; timeout_seconds?: number; reason?: string },
        ) => {
            if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(toolName);
            const action = args?.action === "cancel" ? "cancel" : "wait";
            if (action === "cancel") {
                const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn(toolName)) ?? boundaryBlockedAfterAwait(toolName);
                if (bgRefusal) return bgRefusal;
                const reason = sanitizeSignalWaitReason(args?.reason, `Cancelled by ${toolName}`);
                turnState.pendingActions.push({
                    type: "signal_wait",
                    mode,
                    action: "cancel",
                    reason,
                });
                return acknowledgeTurnBoundary(toolName);
            }
            let names: string[];
            let timeoutSeconds: number | undefined;
            try {
                names = validateSignalWaitNames(args?.names);
                timeoutSeconds = validateSignalWaitTimeout(args?.timeout_seconds);
            } catch (err: any) {
                return failureToolResult(err?.message ?? `Invalid arguments to ${toolName}.`);
            }
            if (controlBridge?.workflowScheduleDeadline && timeoutSeconds !== undefined) {
                const refusal = await workflowScheduleRefusal(controlBridge.workflowScheduleDeadline, { seconds: timeoutSeconds });
                if (refusal) return refusal;
            }
            const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn(toolName)) ?? boundaryBlockedAfterAwait(toolName);
            if (bgRefusal) return bgRefusal;
            const reason = sanitizeSignalWaitReason(args?.reason, `waiting for signal: ${names.join(", ")}`);
            turnState.pendingActions.push({
                type: "signal_wait",
                mode,
                action: "wait",
                names,
                ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
                reason,
            });
            return acknowledgeTurnBoundary(toolName);
        };

        const waitForSignalTool = defineTool("wait_for_signal", {
            description:
                "Durably park this session until one of the named external signals arrives, with an optional timeout. " +
                "Omit timeout_seconds to wait indefinitely without polling or model turns. " +
                "If a matching signal is already buffered, it is consumed immediately in FIFO order. " +
                "User input interrupts the wait for one turn and automatically re-arms with the original deadline unless cancelled via action='cancel'.",
            parameters: {
                type: "object",
                properties: {
                    action: {
                        type: "string",
                        enum: ["wait", "cancel"],
                        description: "Default 'wait'. Pass 'cancel' to cancel an active or interrupted signal wait.",
                    },
                    names: {
                        type: "array",
                        items: { type: "string" },
                        description: "1 to 8 signal names matching /^[a-z0-9_-]{1,64}$/. Required unless action='cancel'.",
                    },
                    timeout_seconds: {
                        type: "number",
                        description: "Optional timeout in seconds (1..86400). Omit for an indefinite durable wait.",
                    },
                    reason: {
                        type: "string",
                        description: "Human-readable reason displayed in session status while waiting.",
                    },
                },
            },
            handler: (args: { action?: "wait" | "cancel"; names?: string[]; timeout_seconds?: number; reason?: string }) =>
                handleSignalWaitCall("signal", "wait_for_signal", args),
        });

        const waitForAnyTool = defineTool("wait_for_any", {
            description:
                "Explicit first-winner durable race among named external signals, user input, optional timeout, and Stop/cancel. " +
                "Deterministic replay precedence: Stop/cancel > accepted user input > matching signal > timeout. " +
                "Returns one typed winner and tombstones losing timers while keeping unconsumed signals buffered.",
            parameters: {
                type: "object",
                properties: {
                    action: {
                        type: "string",
                        enum: ["wait", "cancel"],
                        description: "Default 'wait'. Pass 'cancel' to cancel an active race.",
                    },
                    names: {
                        type: "array",
                        items: { type: "string" },
                        description: "1 to 8 signal names matching /^[a-z0-9_-]{1,64}$/. Required unless action='cancel'.",
                    },
                    timeout_seconds: {
                        type: "number",
                        description: "Optional timeout in seconds (1..86400). Omit for an indefinite race.",
                    },
                    reason: {
                        type: "string",
                        description: "Human-readable reason displayed while racing.",
                    },
                },
            },
            handler: (args: { action?: "wait" | "cancel"; names?: string[]; timeout_seconds?: number; reason?: string }) =>
                handleSignalWaitCall("any", "wait_for_any", args),
        });

        const createSignalWebhookTool = defineTool("create_signal_webhook", {
            description:
                "Mint a revocable capability webhook URL bound to one signal name on this session. " +
                "External services can POST JSON to the returned URL to raise that signal. " +
                "The raw capability URL is returned once and never stored in plaintext or transcripts.",
            parameters: {
                type: "object",
                properties: {
                    signal_name: {
                        type: "string",
                        description: "Signal name matching /^[a-z0-9_-]{1,64}$/.",
                    },
                    label: {
                        type: "string",
                        description: "Optional human-readable label (for example 'GitHub Actions deploy hook').",
                    },
                    expires_in_seconds: {
                        type: "number",
                        description: "Optional expiry in seconds (default 30 days, max 90 days).",
                    },
                    max_uses: {
                        type: "number",
                        description: "Optional maximum number of accepted deliveries (omit for unlimited).",
                    },
                    wake: {
                        type: "boolean",
                        description: "Default false. When true, arriving deliveries wake the session even without an active wait.",
                    },
                },
                required: ["signal_name"],
            },
            handler: async (args: {
                signal_name: string;
                label?: string;
                expires_in_seconds?: number;
                max_uses?: number;
                wake?: boolean;
            }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("create_signal_webhook");
                if (!controlBridge?.createSignalWebhook) {
                    return failureToolResult("create_signal_webhook is unavailable in this deployment (webhook ingress is disabled).");
                }
                try {
                    return await controlBridge.createSignalWebhook(args);
                } catch (err: any) {
                    return failureToolResult(err?.message ?? "create_signal_webhook failed.");
                }
            },
        });

        const cronTool = defineTool("cron", {
            description:
                "Declare a recurring durable schedule owned by the orchestration. " +
                "Use this for independent periodic monitoring, external polling, and scheduled digests so you do NOT need to call wait() at the end of every turn. " +
                "Do not use cron solely to poll sub-agent status; qualifying child updates wake the parent according to contract.wakeOn. " +
                "Use this when you should keep pursuing a goal autonomously until it is done. " +
                "If it is genuinely ambiguous whether the task should become an ongoing recurring workflow, clarify that intent before setting cron. " +
                "Set or update the schedule with seconds + reason. Cancel it with action='cancel'. " +
                "Minimum interval is 15 seconds.",
            parameters: {
                type: "object",
                properties: {
                    seconds: {
                        type: "number",
                        description: "Interval between recurring wake-ups in seconds (minimum 15).",
                    },
                    reason: {
                        type: "string",
                        description: "What to do on each wake-up. Required when setting a schedule.",
                    },
                    action: {
                        type: "string",
                        enum: ["cancel"],
                        description: "Use action='cancel' to clear the active recurring schedule.",
                    },
                },
            },
            handler: async (args: { seconds?: number; reason?: string; action?: "cancel" }) => {
                if (args.action === "cancel") {
                    turnState.queuedActions.push({
                        type: "cron",
                        action: "cancel",
                    });
                    return JSON.stringify({ status: "cancelled" });
                }

                const intervalSeconds = Number(args.seconds);
                if (!Number.isFinite(intervalSeconds)) {
                    return failureToolResult("cron requires seconds or action='cancel'.");
                }
                if (intervalSeconds < 15) {
                    return failureToolResult("cron interval must be at least 15 seconds.");
                }

                const reason = typeof args.reason === "string" ? args.reason.trim() : "";
                if (!reason) {
                    return failureToolResult("cron reason is required when setting a schedule.");
                }

                const refusal = controlBridge?.workflowScheduleDeadline
                    ? await workflowScheduleRefusal(controlBridge.workflowScheduleDeadline, { seconds: intervalSeconds }) : null;
                if (refusal) return refusal;
                turnState.queuedActions.push({
                    type: "cron",
                    action: "set",
                    intervalSeconds,
                    reason,
                });
                return JSON.stringify({ status: "scheduled", interval: intervalSeconds, reason });
            },
        });

        const cronAtTool = defineTool("cron_at", {
            description:
                "Declare a recurring wall-clock schedule owned by the orchestration. " +
                "Use this for calendar-anchored work like 'run nightly at 02:00 UTC' or 'fire Mondays at 09:00 America/New_York'. " +
                "Do NOT implement wall-clock schedules by polling every N minutes with cron(seconds=...) and checking the clock - that wastes tokens and turns. " +
                "For fixed-interval work like 'every 60 seconds', keep using cron(seconds, reason). " +
                "Pass max_fires=1 for a single one-shot scheduled-at-time action. " +
                "Cancel with action='cancel'.",
            parameters: {
                type: "object",
                properties: {
                    minute: { type: "number", description: "Wall-clock minute 0-59. Required when setting a schedule." },
                    hour: { type: "number", description: "Wall-clock hour 0-23. Omit for hourly recurrence." },
                    day_of_week: { type: "number", description: "0-6 with Sunday=0. Weekly recurrence; requires hour. Cannot combine with day_of_month." },
                    day_of_month: { type: "number", description: "1-31. Monthly recurrence; requires hour. Months without that day are skipped (no 'last day' semantics in v1)." },
                    tz: { type: "string", description: "IANA timezone (required). Examples: 'UTC', 'America/Los_Angeles'." },
                    max_fires: { type: "number", description: "Optional positive integer cap on total fires. Use 1 for a one-shot scheduled action." },
                    reason: { type: "string", description: "What to do on each wake-up. Required when setting a schedule." },
                    action: { type: "string", enum: ["cancel"], description: "Use action='cancel' to clear the active recurring schedule (works for either cron or cron_at)." },
                },
            },
            handler: async (args: {
                minute?: number;
                hour?: number;
                day_of_week?: number;
                day_of_month?: number;
                tz?: string;
                max_fires?: number;
                reason?: string;
                action?: "cancel";
            }) => {
                if (args.action === "cancel") {
                    turnState.queuedActions.push({ type: "cron_at", action: "cancel" });
                    // Also surface cron cancellation so a single 'cancel' call clears whichever
                    // schedule kind is active. The orchestration treats this as idempotent.
                    turnState.queuedActions.push({ type: "cron", action: "cancel" });
                    return JSON.stringify({ status: "cancelled" });
                }
                const { normalizeCronAtInput, computeCronAtNextFire } = await import("./cron-at.js");
                const normalized = normalizeCronAtInput({
                    minute: args.minute,
                    hour: args.hour,
                    day_of_week: args.day_of_week,
                    day_of_month: args.day_of_month,
                    tz: args.tz,
                    max_fires: args.max_fires,
                    reason: args.reason,
                });
                if (!normalized.ok) {
                    return `Error: ${normalized.error}`;
                }
                const schedule = normalized.schedule;
                const refusal = controlBridge?.workflowScheduleDeadline
                    ? await workflowScheduleRefusal(controlBridge.workflowScheduleDeadline, { schedule }) : null;
                if (refusal) return refusal;
                // Precompute the nextFireAt as a best-effort answer for the LLM. The orchestration
                // will recompute (and record) the authoritative next-fire via a durable activity.
                let preview: { nextFireAtMs?: number; localTime?: string } = {};
                try {
                    const r = computeCronAtNextFire(schedule, Date.now());
                    preview = { nextFireAtMs: r.nextFireAtMs, localTime: r.localTime };
                } catch {
                    // ignore; orchestration will compute the authoritative result
                }
                turnState.queuedActions.push({
                    type: "cron_at",
                    action: "set",
                    schedule,
                });
                return JSON.stringify({
                    status: "scheduled",
                    kind: "wall-clock",
                    nextFireAt: preview.nextFireAtMs ? new Date(preview.nextFireAtMs).toISOString() : undefined,
                    localTime: preview.localTime,
                    tz: schedule.tz,
                    reason: schedule.reason,
                    ...(schedule.maxFires !== undefined ? { maxFires: schedule.maxFires } : {}),
                });
            },
        });

        const askUserTool = defineTool("ask_user", {
            // Keep in sync with systemToolDefs() — defensive override.
            overridesBuiltInTool: true,
            description:
                "Ask the user a question and wait for their response. " +
                "Use this when you need clarification or user input before proceeding.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The question to ask the user" },
                    choices: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional list of choices for the user",
                    },
                    allowFreeform: {
                        type: "boolean",
                        description: "Whether to allow freeform text input (default: true)",
                    },
                },
                required: ["question"],
            },
            handler: async (args: { question: string; choices?: string[]; allowFreeform?: boolean }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("ask_user");
                // Workflow agent states (R14): no person answers here; no input-required state is opened.
                if (controlBridge?.workflowAgentSubtree === true) return WORKFLOW_ASK_USER_REFUSAL;
                const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn("ask_user")) ?? boundaryBlockedAfterAwait("ask_user");
                if (bgRefusal) return bgRefusal;
                const bounded = boundQuestionAndChoices(args.question, args.choices, args.allowFreeform ?? true);
                if (opts?.onEvent) {
                    try {
                        if (bounded.questionCut) opts.onEvent(buildOversizedReplyEvent({ field: "question", rawBytes: bounded.questionRawBytes, limitBytes: MAX_QUESTION_BYTES, action: "cut" }));
                        if (bounded.choicesCut) opts.onEvent(buildOversizedReplyEvent({ field: "choices", rawBytes: bounded.choicesRawBytes, limitBytes: MAX_CHOICES_BYTES, action: "cut" }));
                        opts.onEvent({ eventType: "session.input_required_started", data: { question: bounded.question, choices: bounded.choices, allowFreeform: bounded.allowFreeform ?? true } });
                    } catch {}
                }
                turnState.pendingActions.push({ type: "input_required", question: bounded.question, choices: bounded.choices, allowFreeform: bounded.allowFreeform ?? true });
                return acknowledgeTurnBoundary("ask_user");
            },
        });

        // show_artifact — schema comes from the shared spec so the declaration
        // the LLM sees and the handler that runs cannot drift apart.
        //
        // This is a pure presentation signal: it records a durable event and
        // returns. It does NOT end the turn (the agent should keep talking) and
        // it deliberately does not verify the artifact exists — the worker's
        // artifact store is not reachable from here, and a portal that receives
        // a name it cannot find simply leaves the preview where it was. Naming
        // a file that was never written costs the agent one wasted event, not a
        // broken session.
        const showArtifactTool = defineTool("show_artifact", {
            ...SHOW_ARTIFACT_TOOL_SPEC,
            handler: async (args: { filename?: string; fullscreen?: boolean; note?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("show_artifact");
                const filename = String(args?.filename || "").trim();
                if (!filename) return failureToolResult("show_artifact requires a filename.");
                if (!opts?.onEvent) {
                    return failureToolResult("show_artifact is unavailable in this session (no event channel).");
                }
                const fullscreen = args?.fullscreen === true;
                try {
                    opts.onEvent({
                        eventType: "session.artifact_presented",
                        data: {
                            filename,
                            fullscreen,
                            ...(args?.note ? { note: String(args.note) } : {}),
                        },
                    });
                } catch {
                    return failureToolResult(`could not present ${filename}.`);
                }
                // artifact:// is the portal's own link scheme — the transcript
                // renderer turns it into a button that reopens this preview, so
                // the reply stays useful long after the live push is gone.
                return JSON.stringify({
                    shown: true,
                    filename,
                    fullscreen,
                    // this.sessionId, not the durableSessionId const declared
                    // further down runTurn — a closure over a not-yet-evaluated
                    // const is a temporal-dead-zone trap waiting for someone to
                    // move this block.
                    link: artifactUri(this.sessionId, filename),
                    note: "The user's portal is now previewing this file. Include the link in your reply so it can be reopened later.",
                });
            },
        });

        // Canvas tools. The handlers check the arguments and shape the
        // results; the bridge methods (canvas-operations.ts) do the work and
        // apply the target rules (resolveCanvasTarget). Every agent turn's
        // bridge carries them, and a Workflow script's tool session gets a
        // canvas-only bridge (prepareWorkflowTools). With no bridge, a
        // handler refuses with a clear message.
        const drawCanvasTool = defineTool("draw_canvas", {
            ...DRAW_CANVAS_TOOL_SPEC,
            handler: async (args: { html?: string; fromArtifact?: { sessionId?: string; filename?: string; expectedSha256?: string }; note?: string; responseContract?: unknown; slot?: number; name?: string; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("draw_canvas");
                if (typeof (controlBridge as any)?.drawCanvas !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                if (args?.html !== undefined && typeof args.html !== "string") {
                    return failureToolResult("html must be a string (the complete document; empty string clears).");
                }
                const hasHtml = typeof args?.html === "string";
                const fromArtifact = args?.fromArtifact && typeof args.fromArtifact === "object" ? args.fromArtifact : null;
                if (hasHtml === Boolean(fromArtifact)) {
                    return failureToolResult("pass exactly one source — html (inline document; empty string clears) OR fromArtifact ({filename, sessionId?}).");
                }
                if (fromArtifact && !String(fromArtifact.filename || "").trim()) {
                    return failureToolResult("fromArtifact.filename is required.");
                }
                const html = hasHtml ? String(args?.html ?? "") : undefined;
                // The store caps TEXT artifacts at 1 MiB (TEXT_ARTIFACT_MAX_BYTES);
                // refuse short of it so the failure is a clear message, not a
                // store error surfacing raw. fromArtifact sizes are checked in
                // the bridge, where the bytes first exist.
                if (html !== undefined) {
                    const inlineBytes = Buffer.byteLength(html, "utf8");
                    if (inlineBytes > 900_000) {
                        return failureToolResult(`canvas document is ${inlineBytes} bytes; keep it under 900 KB. `
                            + "Aggregate the data and avoid embedded raster images (see the html-visuals skill).");
                    }
                }
                const note = args?.note ? String(args.note) : undefined;
                // A cleared canvas accepts nothing, so a contract on an empty
                // draw is dropped rather than armed against a blank page.
                const contractResult = html === "" ? {} : normalizeCanvasContractShared(args?.responseContract);
                if (contractResult.error) return failureToolResult(`invalid responseContract: ${contractResult.error}`);
                const result = await (controlBridge as any).drawCanvas({
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                    ...(args?.name !== undefined ? { name: String(args.name) } : {}),
                    ...(html !== undefined ? { html } : {}),
                    ...(fromArtifact ? { fromArtifact: {
                        ...(fromArtifact.sessionId ? { sessionId: String(fromArtifact.sessionId) } : {}),
                        filename: String(fromArtifact.filename),
                        ...(fromArtifact.expectedSha256 ? { expectedSha256: String(fromArtifact.expectedSha256) } : {}),
                    } } : {}),
                    note,
                    responseContract: contractResult.contract,
                });
                if (result?.error) {
                    return failureToolResult(
                        `Could not draw the canvas: ${result.error}\n`
                        + "Address the reported reason before retrying."
                        + (fromArtifact ? " If using a saved canvas app, use find_canvas_app to verify its source." : "")
                    );
                }
                // No emit here, deliberately. The bridge committed the bytes
                // and then the durable canvas_updated event, awaited and in
                // that order; the persisted event is ALSO the live path (the
                // same delivery show_artifact rides). A second in-memory emit
                // would only risk the event landing twice in transcripts.
                // session-proxy's generic persister additionally lists
                // canvas_updated as already-persisted, so no path can
                // double-insert it.
                return JSON.stringify({
                    drawn: true,
                    rev: result.rev,
                    ...(result.slot ? { slot: result.slot } : {}),
                    ...(result.name !== undefined ? { name: result.name } : {}),
                    sizeBytes: result.sizeBytes,
                    // The interface card: manifest summary + the EFFECTIVE
                    // contract (post-precedence, post-normalization — what the
                    // browser will actually enforce). This is how the agent
                    // learns a stored app's I/O without reading the file.
                    ...(result.source ? { source: result.source } : {}),
                    ...(result.app ? { app: result.app } : {}),
                    ...(result.responseContract ? { responseContract: result.responseContract } : {}),
                    ...(result.manifestWarning ? { manifestWarning: result.manifestWarning } : {}),
                    ...(result.sizeBytes > 524_288
                        ? { warning: "Canvas over 512 KB — consider aggregating; large documents cost output tokens on every redraw." }
                        : {}),
                    // Named `reminder`, not `note`: the tool's `note` ARGUMENT
                    // is the revision caption, and echoing a different string
                    // under the same name read as the caption being replaced.
                    reminder: "The canvas updated live on the user's screen. Do not paste canvas links into your reply.",
                });
            },
        });

        const updateCanvasTool = defineTool("update_canvas", {
            ...UPDATE_CANVAS_TOOL_SPEC,
            handler: async (args: { data?: unknown; patch?: unknown; note?: string; slot?: number; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("update_canvas");
                if (typeof (controlBridge as any)?.updateCanvas !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const hasData = args?.data !== undefined;
                const hasPatch = args?.patch !== undefined;
                if (hasData === hasPatch) {
                    return failureToolResult("pass exactly one of data (replace the whole state) or patch (RFC 7386 merge patch — only the changed subtree; null deletes a key).");
                }
                const body = hasData ? args.data : args.patch;
                const label = hasData ? "data" : "patch";
                if (Array.isArray(body)) {
                    return failureToolResult(`${label} must be a JSON object, not an array — wrap it: { items: [...] }.`);
                }
                if (!body || typeof body !== "object") {
                    return failureToolResult(`${label} must be a JSON object.`);
                }
                const serialized = JSON.stringify(body);
                const sizeBytes = Buffer.byteLength(serialized, "utf8");
                // The bridge enforces the real cap on the MERGED state; this
                // is the cheap early refusal for an oversized message body.
                if (sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES) {
                    return failureToolResult(`${label} tick is ${sizeBytes} bytes serialized; the cap is ${CANVAS_LIVE_STATE_MAX_BYTES}. Aggregate before sending, or redraw if the shape truly grew.`);
                }
                const note = args?.note ? String(args.note) : undefined;
                const result = await (controlBridge as any).updateCanvas({
                    ...(hasData ? { data: body } : { patch: body }),
                    note,
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                });
                if (result?.error) {
                    return failureToolResult(`Could not update the canvas: ${result.error}`);
                }
                return JSON.stringify({
                    updated: true,
                    mode: result.mode ?? label,
                    ...(result.dataRev !== undefined ? { dataRev: result.dataRev } : {}),
                    ...(result.seq !== undefined ? { seq: result.seq } : {}),
                    // The MERGED size — what the whole state weighs after this
                    // tick, not the size of the message body.
                    sizeBytes: result.sizeBytes ?? sizeBytes,
                    reminder: "The page received the tick live; it patches itself in place. No chat mention needed.",
                });
            },
        });

        const showCanvasTool = defineTool("show_canvas", {
            ...SHOW_CANVAS_TOOL_SPEC,
            handler: async (args: { slot?: number; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("show_canvas");
                if (typeof (controlBridge as any)?.showCanvas !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const result = await (controlBridge as any).showCanvas({
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                });
                if (result?.error) {
                    return failureToolResult(`Could not present the canvas: ${result.error}`);
                }
                return JSON.stringify({ presented: true, slot: result.slot, rev: result.rev,
                    reminder: "The user's view turns to that canvas (unless they dismissed it). Nothing was redrawn." });
            },
        });
        const readCanvasTool = defineTool("read_canvas", {
            ...READ_CANVAS_TOOL_SPEC,
            handler: async (args: { offset?: number; maxBytes?: number; manifestOnly?: boolean; include_data?: boolean; slot?: number; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("read_canvas");
                if (typeof (controlBridge as any)?.readCanvas !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const result = await (controlBridge as any).readCanvas({
                    offset: args?.offset,
                    maxBytes: args?.maxBytes,
                    manifestOnly: Boolean(args?.manifestOnly),
                    includeData: Boolean(args?.include_data),
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                });
                if (result?.error) {
                    return failureToolResult(`Could not read the canvas: ${result.error}`);
                }
                if (!result?.exists) return "No canvas has been drawn on this session yet.";
                return JSON.stringify(result);
            },
        });
        const canvasKvTool = defineTool("canvas_kv", {
            ...CANVAS_KV_TOOL_SPEC,
            handler: async (args: { op?: string; key?: string; value?: unknown; prefix?: string; limit?: number; after?: string; ifMatch?: number; slot?: number; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("canvas_kv");
                if (typeof (controlBridge as any)?.canvasKv !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const op = String(args?.op ?? "");
                if (!["get", "put", "list", "delete"].includes(op)) return failureToolResult("op must be get, put, list or delete.");
                const result = await (controlBridge as any).canvasKv({
                    op,
                    ...(args?.key !== undefined ? { key: String(args.key) } : {}),
                    ...(args?.value !== undefined ? { value: args.value } : {}),
                    ...(args?.prefix !== undefined ? { prefix: String(args.prefix) } : {}),
                    ...(args?.limit !== undefined ? { limit: args.limit } : {}),
                    ...(args?.after !== undefined ? { after: String(args.after) } : {}),
                    ...(args?.ifMatch !== undefined ? { ifMatch: args.ifMatch } : {}),
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                });
                if (result?.error) {
                    return failureToolResult(`canvas_kv ${op} failed: ${result.error}`);
                }
                return JSON.stringify(result);
            },
        });
        const publishCanvasAppTool = defineTool("publish_canvas_app", {
            ...PUBLISH_CANVAS_APP_TOOL_SPEC,
            handler: async (args: { name?: string; description?: string; tags?: string[]; slot?: number; session_id?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("publish_canvas_app");
                if (typeof (controlBridge as any)?.publishCanvasApp !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const result = await (controlBridge as any).publishCanvasApp({
                    name: args?.name, description: args?.description,
                    ...(Array.isArray(args?.tags) ? { tags: args.tags } : {}),
                    ...(args?.slot !== undefined ? { slot: args.slot } : {}),
                    ...(args?.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
                });
                if (result?.error) {
                    return failureToolResult(`Could not publish the app: ${result.error}`);
                }
                return JSON.stringify(result);
            },
        });
        const findCanvasAppTool = defineTool("find_canvas_app", {
            ...FIND_CANVAS_APP_TOOL_SPEC,
            handler: async (args: { query?: string; limit?: number }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("find_canvas_app");
                if (typeof (controlBridge as any)?.findCanvasApp !== "function") {
                    return failureToolResult("the canvas bridge is unavailable on this session.");
                }
                const result = await (controlBridge as any).findCanvasApp({ query: args?.query, limit: args?.limit });
                if (result?.error) {
                    return failureToolResult(`Could not search the app catalog: ${result.error}`);
                }
                if (!result?.count) return JSON.stringify({ count: 0, apps: [], note: "No published app matches. Build one, and publish_canvas_app it when the user wants it shared." });
                return JSON.stringify(result);
            },
        });
        const loadCaller = () => ({ ...(turnState.commands ? { signal: turnState.commands.signal } : {}), ...(opts?.workflowStep ? { workflowStep: opts.workflowStep } : {}) });
        const loadSkillTool = defineTool("load_skill", {
            ...(this.config.workspaceTools ? LOAD_SKILL_WITH_PATH_TOOL_SPEC : LOAD_SKILL_TOOL_SPEC),
            handler: async (args: { name?: string; path?: string; unload?: string }, invocation: any) => {
                // Section 4.12: a skill from a file, or dropping one.
                if (this.config.workspaceTools && (args?.path !== undefined || args?.unload !== undefined)) {
                    if (args.unload !== undefined) {
                        const dropped = await this.unloadByPath("skill", args.unload);
                        return dropped.ok ? `Unloaded skill "${args.unload}". It is no longer offered from the next turn.` : `Error: ${dropped.error}`;
                    }
                    const loaded = await this.loadByPath("skill", args.path, loadCaller());
                    if (!loaded.ok) return `Error: ${loaded.error}`;
                    return `[SKILL: ${loaded.name}]\n${loaded.description ? `${loaded.description}\n\n` : ""}${loaded.body}\n\n`
                        + `(Loaded from ${loaded.absolute}. It stays loaded in this session and wins over a repo or personal skill of the same name.)`;
                }
                const includeSkillDir = this.config.canReadWorkerDisk ?? sessionCanReadWorkerDisk({
                    excludedTools: this.config.excludedTools,
                    availableTools: this.config.workflowToolLimit ?? null,
                });
                // In a session with a sandbox, the agent's tools cannot read this worker's skill folders: they get a copy.
                const sandbox = this.config.toolsSandboxManaged;
                const sandboxSkillNote = async (skill: { name: string; dir?: string; workspacePath?: string }): Promise<string | null> => {
                    if (!sandbox) return null;
                    if (skill.workspacePath) return formatSandboxSkillNote({ inWorkspace: skill.workspacePath });
                    if (!skill.dir || !sandbox.copySkillFiles) return null;
                    return sandbox.copySkillFiles({ name: skill.name, dir: skill.dir }, {
                        ...invocation,
                        ...(opts?.turnIndex !== undefined ? { turnIndex: opts.turnIndex } : {}),
                        ...(opts?.turnName ? { turnName: opts.turnName } : {}),
                        ...(opts?.turnAttempt ? { turnAttempt: opts.turnAttempt } : {}),
                        ...(opts?.workflowStep ? { workflowStep: opts.workflowStep } : {}),
                        ...(turnState.modelRun ? { modelRun: turnState.modelRun } : {}),
                        ...(turnState.commands ? { turnSignal: turnState.commands.signal } : {}),
                    });
                };
                const name = String(args?.name ?? "").trim();
                if (name.startsWith("cap1.")) {
                    if (!this.config.capabilityServices) return "Error: capability service unavailable.";
                    try {
                        const loaded = await this.config.capabilityServices.load(name, "skill");
                        if (!includeSkillDir && loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
                            const copy = { ...(loaded as Record<string, unknown>) };
                            delete copy.dir;
                            if (copy.notice === SKILL_FOLDER_CAPABILITY_NOTICE) delete copy.notice;
                            const { name: skillName, dir } = loaded as { name?: unknown; dir?: unknown };
                            const note = typeof dir === "string"
                                ? await sandboxSkillNote({ name: typeof skillName === "string" ? skillName : "skill", dir })
                                : null;
                            // First, as below: a long text is cut at its end.
                            return JSON.stringify(note ? Object.assign({ notice: note }, copy, { notice: note }) : copy);
                        }
                        return JSON.stringify(loaded);
                    } catch (error) {
                        return failureToolResult(error);
                    }
                }
                if (!name) return "Error: name is required.";
                // Order is loaded-by-path -> catalog -> adopted repo skills (never shadowing catalog).
                const skill = this.resolveSkillByName(name);
                if (!skill) {
                    // n5m3: Keep Worker sessions (empty adoptedSkillCatalog) byte-equal to main's exact name list.
                    const names = this.adoptedSkillCatalog.length === 0
                        ? [...this.loadedSkillCatalog, ...this.skillCatalog].map((s) => s.name).sort().join(", ")
                        : (() => {
                            const seen = new Set<string>();
                            return [...this.loadedSkillCatalog, ...this.skillCatalog, ...this.adoptedSkillCatalog]
                                .filter((s) => {
                                    const k = s.name.toLowerCase();
                                    if (seen.has(k)) return false;
                                    seen.add(k);
                                    return true;
                                })
                                .map((s) => s.name)
                                .sort()
                                .join(", ");
                        })();
                    return `Error: no skill named ${JSON.stringify(name)}. Available: ${names || "(none)"}.`;
                }
                const text = formatLoadSkillResult(skill, { includeSkillDir });
                const note = await sandboxSkillNote(skill);
                return note ? `${note}\n\n${text}` : text;
            },
        });

        const capabilityTools = Object.entries(CAPABILITY_TOOL_SPECS).map(([name, spec]) => defineTool(name, {
            ...spec,
            handler: async (args: any) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(name);
                const service = this.config.capabilityServices;
                if (!service) return "Error: capability service unavailable.";
                try {
                    if (name === "search_capabilities") return JSON.stringify(await service.search(args));
                    if (name === "load_agent_guidelines") return JSON.stringify(await service.load(args.ref, "agent"));
                    if (name === "list_session_capabilities") return JSON.stringify(await service.list());
                    if (this.config.nativeSubagents === "sync") {
                        const tasks = (await this.copilotSession.rpc.tasks.list()).tasks;
                        if (tasks.some(task => task.type === "agent" && (task.status === "running" || task.status === "idle"))) {
                            return "Error: finish native tasks before changing package capabilities.";
                        }
                    }
                    const result = await service.use(args);
                    if (!result.changed) return JSON.stringify(result);
                    turnState.pendingActions.push({ type: "completed", content: "Package capability selections updated.",
                        forceContinuePrompt: "Package capability selections changed. The same session has refreshed its tools and MCP servers. Continue the user's original task using the selected capabilities; do not repeat the completed activation." });
                    return `${JSON.stringify(result)}\n${acknowledgeTurnBoundary("use_package")}`;
                } catch (error) { return failureToolResult(error); }
            },
        }));

        // list_available_models — returns data inline (no abort/continuation needed)
        const listModelsTool = defineTool("list_available_models", {
            description:
                "List all available LLM models across all configured providers. " +
                "Returns each model's exact qualified name (provider:model), description, and cost tier. " +
                "Also returns this session's current configured provider, model, and reasoning effort for the current turn. " +
                "This output is the authoritative source for model selection. " +
                "Use this when choosing the best model for a sub-agent task, or when the user asks about available models. " +
                "If you plan to pass spawn_agent(model=...), you must choose an exact provider:model value from this list and must not invent or shorten names. " +
                "Models may also list supported reasoning efforts; pass spawn_agent(reasoning_effort=...) only with one of those listed values. " +
                "Models also list supported context tiers; use spawn_agent(context_tier=...) to override inherited context when switching models. " +
                "When choosing a model for a sub-agent, prefer lower-cost models for simple tasks " +
                "and higher-cost models for complex reasoning tasks.",
            parameters: {
                type: "object",
                properties: {},
            },
            handler: async () => {
                return [
                    formatCurrentModelConfig(this.config),
                    opts?.modelSummary || "No model providers configured.",
                ].join("\n\n");
            },
        });

        const isV2Sdk = this.config.activeCopilotSdkVersion === "v2" || this.config.copilotSdkVersion === "v2";
        const regenerateContextTool = defineTool("regenerate_context", {
            ...(isV2Sdk ? { isTerminal: true } : {}),
            description:
                "Regenerate YOUR OWN context: your transcript is archived, distilled into a resume "
                + "package, and your working memory is rebuilt fresh from it at the next turn boundary. "
                + "Durable state (facts, artifacts, children, schedule, chat history) is untouched; "
                + "workspace files are dropped (the package maps how to recreate them). Use when "
                + "context_health reads degraded, or you notice yourself losing track of earlier work. "
                + "Rate-limited (once per epoch, 6h cooldown). Finish the current step FIRST — this ends the turn.",
            parameters: {
                type: "object",
                properties: {
                    handoff: {
                        type: "string",
                        description:
                            "Your own statement of what matters right now: mission, in-flight work, "
                            + "commitments, pitfalls. This is a HINT to the distiller (cross-checked "
                            + "against the transcript), max 4000 chars.",
                    },
                    instructions: {
                        type: "string",
                        description:
                            "Optional distilling instructions — HOW to distill (e.g. 'preserve every SQL "
                            + "snippet verbatim', 'drop the debugging tangents'). Max 4000 chars.",
                    },
                },
                required: ["handoff"],
            },
            handler: async (args: { handoff: string; instructions?: string }) => {
                const failResult = (message: string) => isV2Sdk
                    ? { resultType: "failure" as const, textResultForLlm: message, error: message }
                    : message;
                if (hasTerminalTurnBoundary(turnState)) return failResult(blockedAfterTurnBoundary("regenerate_context"));
                if (!controlBridge?.regenerateContext) return failResult("Error: regenerate_context is unavailable in this session.");
                const result = await controlBridge.regenerateContext({
                    handoff: String(args.handoff ?? ""),
                    ...(args.instructions ? { instructions: String(args.instructions) } : {}),
                });
                if (/regeneration accepted/i.test(String(result))) {
                    turnState.pendingActions.push({
                        type: "completed",
                        content: "Context regeneration requested. The runtime rebuilds this session's context at the boundary.",
                    });
                    return `${result}\n${acknowledgeTurnBoundary("regenerate_context")}`;
                }
                return failResult(String(result));
            },
        });
        const regenerateAgentTool = defineTool("regenerate_agent", {
            description:
                "Regenerate a DIRECT child agent's context in place (its transcript is archived, "
                + "distilled, and rebuilt) while it keeps its identity, queue, facts, and its link to you. "
                + "Prefer this over killing and respawning a degraded long-running child. Applies at the "
                + "child's next turn boundary; per-child rate limits apply.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The child session id (raw UUID or session-<uuid>)." },
                    handoff: { type: "string", description: "Optional hint to the child's distiller about what the child should stay focused on (max 4000 chars)." },
                    instructions: { type: "string", description: "Optional distilling instructions — HOW to distill the child's transcript (max 4000 chars)." },
                },
                required: ["agent_id"],
            },
            handler: async (args: { agent_id: string; handoff?: string; instructions?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("regenerate_agent");
                if (!controlBridge?.regenerateAgent) return "Error: regenerate_agent is unavailable in this session.";
                return await controlBridge.regenerateAgent({
                    agent_id: String(args.agent_id ?? ""),
                    ...(args.handoff ? { handoff: String(args.handoff) } : {}),
                    ...(args.instructions ? { instructions: String(args.instructions) } : {}),
                });
            },
        });
        const setSessionModelTool = defineTool("set_session_model", {
            description:
                "Switch this session's model for the next turn boundary. " +
                "Call list_available_models first and pass an exact provider:model value returned there. " +
                "A model change ends the current turn; the runtime continues on the selected model. " +
                "Or pass only title to rename and lock this session without ending the turn. " +
                "An empty title unlocks the current title without changing its text. Named-agent prefixes are kept. " +
                "Title changes are refused for system and Workflow sessions, including Workflow agent children. At least one of model or title is required.",
            parameters: {
                type: "object",
                properties: {
                    model: { type: "string", description: "Exact provider:model value from list_available_models." },
                    title: { type: "string", description: "New locked session title, or an empty string to unlock its current text. Title-only does not end the turn." },
                    reasoning_effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], description: "Optional reasoning effort supported by the selected model." },
                    context_tier: { type: "string", enum: ["default", "long_context"], description: "Optional context-window tier supported by the selected model. Omit to keep a compatible current tier; a tier-less model clears it for the runtime-preferred tier." },
                },
            },
            handler: async (args: { model?: string; title?: string; reasoning_effort?: ReasoningEffort; context_tier?: ContextTier }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("set_session_model");
                const model = String(args.model || "").trim();
                const hasTitle = args.title !== undefined;
                if (args.model !== undefined && !model) return failureToolResult("model must not be empty.");
                if (!model && !hasTitle) return failureToolResult("at least one of model or title is required.");
                if (hasTitle && (typeof args.title !== "string" || (args.title !== "" && !args.title.trim()))) {
                    return failureToolResult("title must be nonempty text, or exactly an empty string to unlock.");
                }
                if (!model && args.reasoning_effort !== undefined) return failureToolResult("reasoning_effort requires model.");
                if (!model && args.context_tier !== undefined) return failureToolResult("context_tier requires model.");
                if (args.context_tier !== undefined && args.context_tier !== "default" && args.context_tier !== "long_context") {
                    return failureToolResult("context_tier must be one of default, long_context.");
                }
                const reasoningEffort = args.reasoning_effort ? normalizeReasoningEffort(args.reasoning_effort) : undefined;
                if (args.reasoning_effort && !reasoningEffort) {
                    return failureToolResult("reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max.");
                }
                if (!controlBridge) return failureToolResult(model
                    ? "set_session_model is unavailable in this session."
                    : "session title changes are unavailable in this session.");
                const result = await controlBridge.setSessionModel({
                    ...(model ? { model } : {}),
                    ...(hasTitle ? { title: args.title } : {}),
                    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
                    ...(args.context_tier !== undefined ? { context_tier: args.context_tier } : {}),
                });
                if (!model) return result;
                if (/model switch accepted/i.test(String(result))) {
                    turnState.pendingActions.push({
                        type: "completed",
                        content: "Model switch requested. Continuing on the selected model.",
                    });
                    return `${result}\n${acknowledgeTurnBoundary("set_session_model")}`;
                }
                if (/set_session_model failed/i.test(String(result)) || !/model switch accepted/i.test(String(result))) {
                    turnState.pendingActions.push({
                        type: "completed",
                        content: "Model switch failed. Continuing on the unchanged model.",
                    });
                    return `${result}\n${acknowledgeTurnBoundary("set_session_model")}`;
                }
                return result;
            },
        });

        const sendSessionMessageTool = defineTool("send_session_message", {
            description:
                "Send an auditable asynchronous request to another PilotSwarm session. Use list_sessions first to find the target session id. " +
                "Keep the body concise and include relevant fact/artifact links instead of transcripts. " +
                "Set expects_response=true when you need an answer back. The target must answer with reply_session_message; its normal chat transcript is not the response channel.",
            parameters: {
                type: "object",
                properties: {
                    session_id: { type: "string", description: "Target session id." },
                    subject: { type: "string", description: "Short request subject." },
                    body: { type: "string", description: "Request body, concise and self-contained." },
                    reason: { type: "string", enum: ["help", "guidance", "fact-request", "status-request", "handoff"], description: "Optional request reason." },
                    expects_response: { type: "boolean", description: "Whether a response is expected." },
                    expires_at: { type: "string", description: "Optional ISO timestamp after which the request is stale." },
                },
                required: ["session_id", "subject", "body"],
            },
            handler: async (args: { session_id: string; subject: string; body: string; reason?: string; expects_response?: boolean; expires_at?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("send_session_message");
                if (!controlBridge) return "Error: send_session_message is unavailable in this session.";
                return await controlBridge.sendSessionMessage(args);
            },
        });

        const replySessionMessageTool = defineTool("reply_session_message", {
            description:
                "Reply to a cross-session request previously received from another PilotSwarm session. " +
                "Use this whenever a [SESSION_MESSAGE ... expects_response=true] prompt asks you for an answer. " +
                "Do not only write the answer in your own chat; the sender receives it only if this tool is called.",
            parameters: {
                type: "object",
                properties: {
                    request_id: { type: "string", description: "Request id being answered." },
                    session_id: { type: "string", description: "Session id that should receive the reply." },
                    verdict: { type: "string", enum: ["answered", "declined", "blocked", "stale"], description: "Reply outcome." },
                    body: { type: "string", description: "Reply body." },
                },
                required: ["request_id", "session_id", "body"],
            },
            handler: async (args: { request_id: string; session_id: string; body: string; verdict?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("reply_session_message");
                if (!controlBridge) return "Error: reply_session_message is unavailable in this session.";
                return await controlBridge.replySessionMessage(args);
            },
        });

        // Build sub-agent tools
        const spawnAgentTool = defineTool("spawn_agent", {
            description: this.config.toolCompositionTurn ? DURABLE_COMPOSITION_SPAWN_DESCRIPTION : DURABLE_SPAWN_DESCRIPTION,
            parameters: {
                type: "object",
                properties: {
                    ...(this.config.workspaceTools ? { workspace: SPAWN_WORKSPACE_PARAMETER } : {}),
                    agent_name: {
                        type: "string",
                        description: this.config.toolCompositionTurn
                            ? "Name of a known user-creatable agent to spawn. Its declared tools and startup requirement load automatically. Its default grant is none; opt in to a parent capability grant. Do not override system_message. Worker-managed system agents are not valid here."
                            : "Name of a known user-creatable agent to spawn (from ps_list_agents). Its instructions, tools, and startup requirement load automatically. Optionally pass task for an assignment; otherwise its initial prompt is used. Do not override system_message or tool_names. Worker-managed system agents are not valid here.",
                    },
                    task: {
                        type: "string",
                        description: "The assignment for the child, whether named or custom. A named agent retains its instructions, tools, and startup requirement. Required for custom agents; optional for named agents, whose initial prompt is the default.",
                    },
                    model: {
                        type: "string",
                        description: "Optional exact provider:model override from list_available_models. Do not invent or shorten model names.",
                    },
                    reasoning_effort: {
                        type: "string",
                        enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
                        description: "Optional reasoning effort override from list_available_models for the selected model. If omitted, inherits the parent's reasoning effort.",
                    },
                    context_tier: {
                        type: "string",
                        enum: ["default", "long_context"],
                        description: "Optional context-window tier for the child. If omitted, inherits the parent tier. When changing model, use a supported context tier from list_available_models; pass default for a model that only supports default context.",
                    },
                    system_message: {
                        type: "string",
                        description: "Optional custom system message. Only for custom agents.",
                    },
                    ...(this.config.toolCompositionTurn ? { grant: TOOL_GRANT_PARAMETER, tools: TOOL_CEILING_PARAMETER } : {}),
                    tool_names: {
                        type: "array",
                        items: { type: "string" },
                        description: this.config.toolCompositionTurn
                            ? "Deprecated. Keeps the previous tool-name selection for custom agents. Cannot be combined with grant or tools."
                            : "Optional tool names list. Only for custom agents.",
                    },
                    title: {
                        type: "string",
                        description: "Optional session title for the spawned sub-agent. Omit it to let the agent definition or later title summarization decide the name.",
                    },
                    lock_title: {
                        type: "boolean",
                        description: "Keep the title instead of replacing it with a summary. Defaults to true when title is supplied, false otherwise.",
                    },
                    contract: {
                        type: "object",
                        description: "Optional named argument on spawn_agent; no separate contract tool exists. Example: contract={purpose:'Market scan',successCriteria:['answer with source-backed summary'],expectedFacts:[{key:'result/market-scan',required:true}],expectedArtifacts:[],validationMode:'warn',wakeOn:'material_change'}. Set wakeOn to 'any' for every update or 'material_change' (default) to suppress no-op heartbeats. For finite delegated work, use 'material_change': an ordinary final reply leaves the child alive and idle, so validate its outputs and then call complete_agent. Reserve 'completion' for actual terminal lifecycle outcomes such as explicit completion, cancellation, failure, or a blocked verdict. Qualifying updates wake the parent automatically; no parent polling timer is required.",
                    },
                },
            },
            handler: async (args: { agent_name?: string; task?: string; model?: string; reasoning_effort?: ReasoningEffort; context_tier?: ContextTier; system_message?: string; tool_names?: string[]; grant?: CapabilityToolGrant; tools?: ToolCeiling; title?: string; lock_title?: boolean; contract?: Record<string, unknown>; workspace?: unknown }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("spawn_agent");
                if (this.config.toolCompositionTurn) {
                    if (Object.hasOwn(args, "tool_names") && (Object.hasOwn(args, "grant") || Object.hasOwn(args, "tools"))) {
                        return failureToolResult("deprecated tool_names cannot be combined with grant or tools.");
                    }
                    if (args.grant !== undefined && !isCapabilityToolGrant(args.grant)) return failureToolResult("grant must be all, none, or a list of distinct tool, package: or mcp: names.");
                    if (args.tools !== undefined && !isToolCeiling(args.tools)) return failureToolResult("tools must be none or a list of 1 to 64 distinct tool names.");
                } else if (Object.hasOwn(args, "grant") || Object.hasOwn(args, "tools")) {
                    return failureToolResult("grant and tools require session orchestration 1.0.84.");
                }
                if (this.config.workflowInsideWorkflow === true && Object.hasOwn(args, "workspace")) {
                    return failureToolResult("a session inside a Workflow cannot choose a different workspace. Omit workspace to inherit the Workflow's Start-time selection.");
                }
                // Session workspaces: the parameter exists only where declared.
                if (!this.config.workspaceTools && Object.hasOwn(args, "workspace")) {
                    const { workspace: _ignored, ...rest } = args;
                    args = rest;
                }
                let childWorkspace: import("./types.js").SessionWorkspaceSelection | undefined;
                const workspaceInherited = !Object.hasOwn(args, "workspace");
                if (Object.hasOwn(args, "workspace")) {
                    if (args.workspace === null || args.workspace === "none") childWorkspace = args.workspace;
                    else {
                        const checked = validateWorkspaceText(args.workspace);
                        if (!checked.ok) return failureToolResult(`${checked.code}: ${checked.message}`);
                        childWorkspace = checked.workspace;
                    }
                } else if (turnState.workspaceDraft !== undefined) {
                    // Inherit the record as it is now: an extra folder added
                    // or removed earlier in this turn counts (section 4.10).
                    childWorkspace = turnState.workspaceDraft;
                }
                if (Object.hasOwn(args, "required_tool") || Object.hasOwn(args, "requiredTool")) {
                    return failureToolResult("required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task.");
                }
                if (!args.agent_name && !args.task) {
                    return failureToolResult("agent_name or task is required.");
                }
                const reasoningEffort = args.reasoning_effort ? normalizeReasoningEffort(args.reasoning_effort) : undefined;
                if (args.reasoning_effort && !reasoningEffort) {
                    return failureToolResult("reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max.");
                }
                if (args.context_tier !== undefined && args.context_tier !== "default" && args.context_tier !== "long_context") {
                    return failureToolResult("context_tier must be one of default, long_context.");
                }
                if (args.lock_title !== undefined && typeof args.lock_title !== "boolean") {
                    return failureToolResult("lock_title must be a boolean.");
                }
                const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
                const lockTitle = args.lock_title ?? (title !== undefined);
                if (lockTitle && !title && !args.agent_name) {
                    return failureToolResult("lock_title=true requires a title or a named agent with a default title.");
                }
                if (controlBridge) {
                    const { workspace: _raw, ...spawnArgs } = args;
                    return await controlBridge.spawnAgent({
                        ...spawnArgs,
                        lock_title: lockTitle,
                        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
                        ...(childWorkspace !== undefined ? { workspace: childWorkspace } : {}),
                        ...(workspaceInherited ? { workspaceInherited: true } : {}),
                    });
                }
                turnState.pendingActions.push({
                    type: "spawn_agent",
                    task: args.task || "",
                    model: args.model,
                    reasoningEffort,
                    ...(args.context_tier !== undefined ? { contextTier: args.context_tier } : {}),
                    systemMessage: args.system_message,
                    toolNames: args.tool_names,
                    ...(this.config.toolCompositionTurn ? { grant: args.grant, tools: args.tools } : {}),
                    agentName: args.agent_name,
                    title,
                    lockTitle,
                    contract: args.contract,
                    ...(childWorkspace !== undefined ? { workspace: childWorkspace } : {}),
                    ...(workspaceInherited ? { workspaceInherited: true } : {}),
                });
                return acknowledgeTurnBoundary("spawn_agent");
            },
        });

        const messageAgentTool = defineTool("message_agent", {
            description:
                "Send a message to a running sub-agent. " +
                "By default the message is enqueued as a prompt for the sub-agent's next turn; deliver \"now\" steers it into the running turn. " +
                "Calling message_agent does NOT finish your turn. After it succeeds, continue with the remaining workflow in the SAME turn unless you intentionally call wait, wait_for_agents, ask_user, or give your final answer.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    message: { type: "string", description: "The message to send to the sub-agent" },
                    contract_patch: { type: "object", description: "Optional structured patch to the child contract for follow-up work. Use 'wakeOn' here to update the parent wake policy for this child mid-flight (e.g. quiet a chatty watcher with wakeOn='material_change' or wake it up with 'any')." },
                    deliver: MESSAGE_AGENT_DELIVER_SCHEMA,
                },
                required: ["agent_id", "message"],
            },
            handler: async (args: { agent_id: string; message: string; contract_patch?: Record<string, unknown>; deliver?: MessageAgentDelivery }, invocation?: { toolCallId?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("message_agent");
                if (args.deliver !== undefined && !MESSAGE_AGENT_DELIVER_SCHEMA.enum.includes(args.deliver)) {
                    return "Error: deliver must be next_turn or now.";
                }
                if (controlBridge) {
                    return await controlBridge.messageAgent(args, { toolCallId: invocation?.toolCallId });
                }
                turnState.pendingActions.push({
                    type: "message_agent",
                    agentId: args.agent_id,
                    message: args.message,
                    contractPatch: args.contract_patch,
                });
                return acknowledgeTurnBoundary("message_agent");
            },
        });

        const checkAgentsTool = defineTool("check_agents", {
            description:
                "Check the current status and latest output of your RUNNING sub-agents (spawned with spawn_agent). " +
                "Returns each sub-agent's ID, task, status (running/completed/failed), and result — in full for children that changed since your last call, one roster line for the rest (pass full=true for everything; Output is capped at 1,000 chars, use read_agent_events for a complete result). " +
                "This is an on-demand snapshot, not a scheduling primitive; do not schedule wait or cron solely to call check_agents. " +
                "This is NOT the same as ps_list_agents — ps_list_agents shows available agent blueprints, check_agents shows your live sub-agent instances.",
            parameters: {
                type: "object",
                properties: {
                    full: {
                        type: "boolean",
                        description: "Return every child in full. Default (false): children unchanged since your last check_agents call are one roster line each.",
                    },
                },
            },
            handler: async (args?: { full?: boolean }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("check_agents");
                if (controlBridge) {
                    return await controlBridge.checkAgents({ full: args?.full === true });
                }
                turnState.pendingActions.push({ type: "check_agents" });
                return acknowledgeTurnBoundary("check_agents");
            },
        });

        const waitForAgentsTool = defineTool("wait_for_agents", {
            description:
                "Block until one or more sub-agents complete. " +
                "Returns the final results of the completed agents. " +
                "If no agent_ids are specified, waits for ALL active sub-agents.",
            parameters: {
                type: "object",
                properties: {
                    agent_ids: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional list of specific agent IDs to wait for. If omitted, waits for all.",
                    },
                },
            },
            handler: async (args: { agent_ids?: string[] }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("wait_for_agents");
                const bgRefusal = (await refuseIfBackgroundTaskHoldsTurn("wait_for_agents")) ?? boundaryBlockedAfterAwait("wait_for_agents");
                if (bgRefusal) return bgRefusal;
                if (controlBridge) {
                    const resolvedAgentIds = await controlBridge.resolveWaitForAgents(args.agent_ids);
                    const postResolveBlocked = boundaryBlockedAfterAwait("wait_for_agents");
                    if (postResolveBlocked) return postResolveBlocked;
                    const normalizedAgentIds = Array.isArray(resolvedAgentIds)
                        ? resolvedAgentIds
                        : (args.agent_ids ?? []);
                    turnState.pendingActions.push({
                        type: "wait_for_agents",
                        agentIds: normalizedAgentIds,
                    });
                    return `[SYSTEM: wait_for_agents acknowledged for ${normalizedAgentIds.length} agent(s). ` +
                        `Continue any remaining work in this SAME turn. Once your current turn naturally ends, ` +
                        `the runtime will suspend until those agents complete.]`;
                }
                turnState.pendingActions.push({
                    type: "wait_for_agents",
                    agentIds: args.agent_ids ?? [],
                });
                return acknowledgeTurnBoundary("wait_for_agents");
            },
        });

        const listSessionsTool = defineTool("list_sessions", {
            description:
                "List all active sessions in the system. " +
                "Returns each session's ID, title, owner, status, parent, iteration count, and creation and last-update timestamps in UTC (ISO 8601), or unknown when unavailable. " +
                "Use Created to identify new sessions and Updated to identify recent activity; an update does not mean a session is new. Use this to discover other running sessions or find sibling agents. " +
                "Leave owner filters unset for normal discovery and system-session checks; only set them when the user explicitly asks to scope by owner, user, system, or unowned sessions.",
            parameters: {
                type: "object",
                properties: {
                    include_system: {
                        type: "boolean",
                        description: "Include system sessions. Default false.",
                    },
                    owner_query: {
                        type: "string",
                        description: "Optional substring match across owner display name, email, subject, or provider. Not for session titles or agent names.",
                    },
                    owner_kind: {
                        type: "string",
                        enum: ["user", "system", "unowned"],
                        description: "Optional owner bucket filter. Use only when explicitly requested.",
                    },
                    query: { type: "string", description: "Optional text search over title, agent id, owner, and summary fields." },
                    session_id: { type: "string", description: "Optional exact session id lookup." },
                    agent_id: { type: "string", description: "Optional exact named-agent id filter." },
                    state: { type: "string", description: "Optional lifecycle state filter." },
                    parent_session_id: { type: "string", description: "Optional direct parent session id filter." },
                    group_id: { type: "string", description: "Optional group id filter. Groups are each viewer's private organization and in-session listings carry no viewer placement, so sessions typically show no group here; the literal string 'null' matches sessions without a visible group." },
                    include_children: { type: "boolean", description: "Include child sessions. Default false." },
                    updated_since: { type: "string", description: "Optional ISO timestamp; include sessions updated since this time." },
                    limit: { type: "number", description: "Maximum rows to return. Default 50, max 100." },
                },
            },
            handler: async (args: {
                include_system?: boolean;
                owner_query?: string;
                owner_kind?: string;
                query?: string;
                session_id?: string;
                agent_id?: string;
                state?: string;
                parent_session_id?: string;
                group_id?: string;
                include_children?: boolean;
                updated_since?: string;
                limit?: number;
            }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("list_sessions");
                if (controlBridge) {
                    return await controlBridge.listSessions(args);
                }
                turnState.pendingActions.push({
                    type: "list_sessions",
                    includeSystem: args.include_system,
                    ownerQuery: args.owner_query,
                    ownerKind: args.owner_kind,
                    query: args.query,
                    sessionId: args.session_id,
                    agentId: args.agent_id,
                    state: args.state,
                    parentSessionId: args.parent_session_id,
                    groupId: args.group_id,
                    includeChildren: args.include_children,
                    updatedSince: args.updated_since,
                    limit: args.limit,
                });
                return acknowledgeTurnBoundary("list_sessions");
            },
        });

        const completeAgentTool = defineTool("complete_agent", {
            description:
                "Gracefully complete a running sub-agent. " +
                "Sends a /done command to the sub-agent, causing it to finish and send its final result back. " +
                "Sub-agents do NOT auto-terminate after their final reply, so it is YOUR responsibility to call this (or cancel_agent / delete_agent) when you no longer need a child \u2014 otherwise it stays idle and counts against your sub-agent budget.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    result: {
                        ...CHILD_SESSION_RESULT_SCHEMA,
                        description: "Optional structured completion result. Declare produced facts in factsWritten and artifacts in artifactsWritten so child contracts can validate references.",
                    },
                },
                required: ["agent_id"],
            },
            handler: async (args: { agent_id: string; result?: Record<string, unknown> }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("complete_agent");
                if (controlBridge) {
                    return await controlBridge.completeAgent(args);
                }
                turnState.pendingActions.push({ type: "complete_agent", agentId: args.agent_id, result: args.result });
                return acknowledgeTurnBoundary("complete_agent");
            },
        });

        const cancelAgentTool = defineTool("cancel_agent", {
            description:
                "Gracefully cancel a running sub-agent. " +
                "Sends a cancel signal to the sub-agent so it can cascade cancellation to its own descendants and stop cleanly. " +
                "Optionally provide a reason for the cancellation.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    reason: { type: "string", description: "Optional reason for cancellation" },
                    partial_result: {
                        ...CHILD_SESSION_RESULT_SCHEMA,
                        description: "Optional structured partial result. Declare produced facts in factsWritten and artifacts in artifactsWritten so child contracts can validate references.",
                    },
                },
                required: ["agent_id"],
            },
            handler: async (args: { agent_id: string; reason?: string; partial_result?: Record<string, unknown> }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("cancel_agent");
                if (controlBridge) {
                    return await controlBridge.cancelAgent(args);
                }
                turnState.pendingActions.push({ type: "cancel_agent", agentId: args.agent_id, reason: args.reason, partialResult: args.partial_result });
                return acknowledgeTurnBoundary("cancel_agent");
            },
        });

        const stopAgentTurnTool = defineTool("stop_agent_turn", {
            description: STOP_AGENT_TURN_DESCRIPTION,
            parameters: STOP_AGENT_TURN_PARAMETERS,
            handler: async (args: { agent_id: string; reason?: string }, invocation?: { toolCallId?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("stop_agent_turn");
                if (!controlBridge?.stopAgentTurn) return "Error: stop_agent_turn is unavailable in this session.";
                return await controlBridge.stopAgentTurn(args, { toolCallId: invocation?.toolCallId });
            },
        });

        const deleteAgentTool = defineTool("delete_agent", {
            description:
                "Gracefully delete a sub-agent entirely. " +
                "The sub-agent first follows the cancellation route for any live descendants, then deletes itself when the subtree is terminal. " +
                "Use this to clean up sub-agents you no longer need.",
            parameters: {
                type: "object",
                properties: {
                    agent_id: { type: "string", description: "The sub-agent's ID (returned by spawn_agent)" },
                    reason: { type: "string", description: "Optional reason for deletion" },
                },
                required: ["agent_id"],
            },
            handler: async (args: { agent_id: string; reason?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("delete_agent");
                if (controlBridge) {
                    return await controlBridge.deleteAgent(args);
                }
                turnState.pendingActions.push({ type: "delete_agent", agentId: args.agent_id, reason: args.reason });
                return acknowledgeTurnBoundary("delete_agent");
            },
        });

        const SYSTEM_TOOL_NAMES = new Set([
    "update_canvas","wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "list_available_models", "set_session_model", "send_session_message", "reply_session_message", "show_artifact", "draw_canvas", "read_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app", "load_skill", "load_agent", "search_capabilities", "load_agent_guidelines", "list_session_capabilities", "use_package", "spawn_agent", "spawn_workflow", "update_workflow", "read_workflow", "send_workflow_input", "enable_workflows", "message_agent", "check_agents", "wait_for_agents", "list_sessions", "complete_agent", "cancel_agent", "stop_agent_turn", "delete_agent"]);

        // Merge user tools with system tools
        const userTools = this.config.tools ?? [];

        // Wrap user tool handlers to augment invocation with the PilotSwarm
        // durable session ID. The Copilot SDK's invocation.sessionId is an
        // internal SDK session ID — we add durableSessionId so tool handlers
        // can identify which durable session is calling without closures.
        // Both IDs are available: invocation.sessionId (SDK) and
        // invocation.durableSessionId (PilotSwarm).
        const durableSessionId = this.sessionId;
        const wrappedUserTools = userTools
            .filter(t => {
                const name = (t as any).name;
                return !SYSTEM_TOOL_NAMES.has(name);
            })
            .map(t => ({
                ...t,
                handler: async (args: any, invocation: any) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary((t as any).name ?? "tool");
                    const counts = turnState.toolCallCounts;
                    const name = String((t as any).name);
                    const bound = this.workflowToolInvocations.get(invocation?.toolCallId);
                    this.workflowToolInvocations.delete(invocation?.toolCallId);
                    const matched = bound?.toolName === name && !invocation?.nativeTaskName && !invocation?.nativeSessionId
                        ? bound : undefined;
                    if (workflowTools && (!matched || matched.signal.aborted)) {
                        return failureToolResult(new Error("Workflow tool callback has no live invocation binding."));
                    }
                    const callerLifetimeId =
                        typeof this.config.sessionLifetimeId === "string" && this.config.sessionLifetimeId.length > 0
                            ? this.config.sessionLifetimeId
                            : (typeof this.config.toolsSandboxManaged?.lifetimeId === "string" && this.config.toolsSandboxManaged.lifetimeId.length > 0
                                ? this.config.toolsSandboxManaged.lifetimeId
                                : null);
                    const isManagedToolsSandbox =
                        this.config.isManagedToolsSandbox === true || Boolean(this.config.toolsSandboxManaged);
                    const augmented = {
                        ...invocation,
                        durableSessionId,
                        lifetimeId: callerLifetimeId,
                        ...(isManagedToolsSandbox ? { isManagedToolsSandbox: true } : {}),
                        ...(this.config.toolsSandboxManaged && opts?.turnIndex !== undefined ? { turnIndex: opts.turnIndex } : {}),
                        ...(this.config.toolsSandboxManaged && opts?.turnName ? { turnName: opts.turnName } : {}),
                        ...(this.config.toolsSandboxManaged && opts?.turnAttempt ? { turnAttempt: opts.turnAttempt } : {}),
                        ...(this.config.toolsSandboxManaged && opts?.workflowStep ? { workflowStep: opts.workflowStep } : {}),
                        ...(this.config.toolsSandboxManaged && turnState.modelRun ? { modelRun: turnState.modelRun } : {}),
                        // Non-sandbox sessions only: this turn's own folders (including same-turn extra folders)
                        // widen the Worker artifact jail. Managed ToolsSandbox sessions use toolsSandboxArtifacts
                        // authorized roots, per-component O_NOFOLLOW confinement, and writer leases instead.
                        ...(!isManagedToolsSandbox ? {
                            workspaceFileRoots: this.workspaceFileRoots(turnState),
                            ...(this.config.workingDirectory ? { workingDirectory: this.config.workingDirectory } : {}),
                        } : {}),
                        workflowScriptInvocation: matched && !matched.signal?.aborted ? matched.provenance : undefined,
                        ...(this.factsAccessor ? { facts: this.factsAccessor } : {}),
                        ...(this.config.toolsSandboxManaged?.artifacts ? { toolsSandboxArtifacts: this.config.toolsSandboxManaged.artifacts } : {}),
                        ...(turnState.stop ? { turnSignal: turnState.stop.signal } : {}),
                        ...(this.config.toolsSandboxManaged && turnState.commands ? { turnSignal: turnState.commands.signal } : {}),
                        ...(matched?.signal ? { turnSignal: matched.signal } : {}),
                        ...(counts ? { countTurnCall: () => { const count = (counts.get(name) ?? 0) + 1; counts.set(name, count); return count; } } : {}),
                    };
                    try {
                        if (this.config.workflowAgentChild) this.assertWorkflowToolsOpen();
                        return await (t as any).handler(args, augmented);
                    } catch (error) {
                        return failureToolResult(error);
                    }
                },
            }));

        const isReadOnlyTuner = this.config.agentIdentity === "agent-tuner";
        // Service sessions (tree-scoped machinery, e.g. the regen distiller)
        // get NO system or sub-agent tools: their toolset is exactly their
        // user tools (the transcript pager). Their system message also forbids
        // side effects, but hard exclusion beats instructions — defense in
        // depth on top of the pager's CMS-column call-time gate. Generalize to
        // a config.serviceKind check if a second service kind ever appears.
        const isServiceSession = this.config.agentIdentity === "regen-distiller";
        // The manager tools are DECLARED only in the manager bundle, but a
        // registered handler is a capability even when the model cannot see
        // the schema. Gate both halves on the same list so there is no tool
        // that exists-but-is-hidden in an ordinary session.
        const isManagerSession = holdsManagerBundle(this.config.agentIdentity);
        const mutatingSystemToolNames = new Set(["send_session_message", "reply_session_message", "draw_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "use_package", "load_agent",
    "update_canvas", "create_signal_webhook"]);
        const systemToolsForTurn: Tool<any>[] = isServiceSession ? [] : [
            waitTool,
            waitOnWorkerTool,
            ...(this.config.signalsTurn === true ? [waitForSignalTool, waitForAnyTool, createSignalWebhookTool] : []),
            cronTool,
            cronAtTool,
            askUserTool,
            reportCycleTool,
            listModelsTool,
            setSessionModelTool,
            regenerateContextTool,
            regenerateAgentTool,
            ...capabilityTools,
            sendSessionMessageTool,
            replySessionMessageTool,
            showArtifactTool,
            // ALWAYS registered, for every session: the handlers refuse when
            // the turn has no canvas bridge, and the bridge applies the
            // target rules (resolveCanvasTarget). A tool
            // that is declared but has no handler hangs the turn: the CLI
            // drops a call with no registered handler on the floor, no error,
            // no response. Registering a guarded handler everywhere means the
            // worst residual case (stale declarations, direct mode without a
            // bridge) is a clean refusal, never a hang.
            drawCanvasTool,
            updateCanvasTool,
            readCanvasTool,
            showCanvasTool,
            canvasKvTool,
            publishCanvasAppTool,
            findCanvasAppTool,
            loadSkillTool,
        ].filter((tool: any) => !isReadOnlyTuner || !mutatingSystemToolNames.has(tool.name));

        // The provider budget tools' REAL handlers are built from the catalog
        // by the host (createProviderTools) and reach this turn as user tools,
        // because they need a database this class cannot see. What is added
        // here is the residual case: a session that got the declarations but
        // no handler for them. Left unregistered, such a call is dropped by
        // the CLI with no response and the turn hangs; a refusal answers it.
        const wiredToolNames = new Set(userTools.map((tool: any) => tool.name));
        const providerToolsForTurn: Tool<any>[] = (!isServiceSession && holdsProviderTools(this.config.agentIdentity))
            ? providerToolsUnavailable("provider budgets are not wired into this session")
                .filter((tool: any) => !wiredToolNames.has(tool.name))
            : [];

        // spawn_workflow runs inline through the control bridge and does not
        // end the turn. Without a bridge it refuses rather than staying
        // silent: a declared tool with no answer hangs the turn.
        // On a turn of session orchestration 1.0.83 (a workflow request turn), the workflow tools describe what their host
        // takes there (R26); every other turn keeps the production descriptions byte for byte.
        const workflowMilestone = controlBridge?.workflowMilestone === true;
        // Workflow test mode is hidden unless the deployment flag is on (spec 16): the tools then describe stop only.
        const workflowSpecs = { milestone: workflowMilestone, testMode: workflowTestModeFromEnv() };
        // Issue #570 (Option A): sessions inside a Workflow may call built-in Workflow tools on their own definitions and
        // Workflows, while keeping the enclosing Workflow's pinned workspace (explicit workspace overrides stay refused).
        const insideWorkflow = this.config.workflowInsideWorkflow === true;
        const insideWorkflowWorkspaceRefusal = JSON.stringify({
            ok: false,
            error: {
                code: "WORKFLOW_COMMAND_INVALID",
                message: "A session inside a Workflow cannot choose a different workspace. Omit workspace to inherit the Workflow's Start-time selection.",
            },
        });
        const spawnWorkflowTool = defineTool("spawn_workflow", {
            ...(workflowMilestone ? SPAWN_WORKFLOW_MILESTONE_TOOL_SPEC : SPAWN_WORKFLOW_TOOL_SPEC),
            handler: async (args: SpawnWorkflowToolArgs, invocation?: { toolCallId?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("spawn_workflow");
                if (insideWorkflow && args?.start === true && Object.hasOwn(args, "workspace")) return insideWorkflowWorkspaceRefusal;
                if (typeof args?.yaml !== "string" || !args.yaml.trim()) return "Error: yaml is required.";
                let workspaceInherited = false;
                if (args.start === true && args.workspace === undefined && turnState.workspaceDraft !== undefined) {
                    args = { ...args, workspace: turnState.workspaceDraft };
                    workspaceInherited = true;
                }
                if (args.inputs !== undefined && (args.inputs === null || typeof args.inputs !== "object" || Array.isArray(args.inputs))) {
                    return "Error: inputs must be a JSON object.";
                }
                if (!controlBridge?.spawnWorkflow) return "Error: spawn_workflow is not available in this session.";
                return await controlBridge.spawnWorkflow(args, { toolCallId: invocation?.toolCallId,
                    ...(workspaceInherited ? { workspaceInherited: true } : {}) });
            },
        });

        // update_workflow / read_workflow (workflow) also run inline through the bridge.
        const updateWorkflowTool = defineTool("update_workflow", {
            ...updateWorkflowToolSpec(workflowSpecs),
            handler: async (args: Record<string, unknown>) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("update_workflow");
                if (!controlBridge?.updateWorkflow) return "Error: update_workflow is not available in this session.";
                // A failure the bridge did not answer is still answered with its code and reason (batch 7, n-3).
                try { return await controlBridge.updateWorkflow(args ?? {}); } catch (error) { return workflowToolErrorPayload(error); }
            },
        });
        const readWorkflowTool = defineTool("read_workflow", {
            ...readWorkflowToolSpec(workflowSpecs),
            handler: async (args: Record<string, unknown>) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("read_workflow");
                if (!controlBridge?.readWorkflow) return "Error: read_workflow is not available in this session.";
                // A failure the bridge did not answer is still answered with its code and reason (batch 7, n-3).
                try { return await controlBridge.readWorkflow(args ?? {}); } catch (error) { return workflowToolErrorPayload(error); }
            },
        });
        // Stage 2.1 / Issue #570 (Option A): the session's Workflow Definitions (definition-tool.ts).
        // Every turn's host runs a Workflow test, a frozen 1.0.82 turn's included.
        const workflowDefinitionTool = defineTool(WORKFLOW_DEFINITION_TOOL, {
            ...workflowDefinitionToolSpec({ milestone: workflowSpecs.milestone }),
            handler: async (args: Record<string, unknown>, invocation?: { toolCallId?: string }) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(WORKFLOW_DEFINITION_TOOL);
                if (insideWorkflow && args?.operation === "start" && Object.hasOwn(args, "workspace")) return insideWorkflowWorkspaceRefusal;
                if (!controlBridge?.workflowDefinition) return "Error: workflow_definition is not available in this session.";
                let workspaceInherited = false;
                if (args.operation === "start" && args.workspace === undefined && turnState.workspaceDraft !== undefined) {
                    args = { ...args, workspace: turnState.workspaceDraft };
                    workspaceInherited = true;
                }
                try { return await controlBridge.workflowDefinition(args ?? {}, { toolCallId: invocation?.toolCallId,
                    ...(workspaceInherited ? { workspaceInherited: true } : {}) }); } catch (error) { return workflowToolErrorPayload(error); }
            },
        });
        // Workflows on demand (owner 2026-11-08T16:55Z): enable_workflows saves the session's flag and ends the turn; the next
        // turn starts at once with the Workflow tools and guidance (the use_package path: forceContinuePrompt). Idempotent:
        // a session that already has them is told so and nothing changes. Refused while native tasks run, as use_package is: the
        // refresh would cancel their shells.
        // Review RLR-F4: activation and native-task admission share the turn-boundary fence. It is closed before the task list
        // is read and the flag saved, so no task is admitted meanwhile; a task call already started (its admission may be in
        // progress) refuses activation; a refusal opens the fence again, a success keeps it closed to the turn's end. A second
        // call while one runs does nothing, so the turn has one continuation.
        const isSystemWorkflowManager = isSystemWorkflowManagerSession({
            sessionId: this.sessionId,
            agentIdentity: this.config.agentIdentity,
            boundAgentName: this.config.boundAgentName,
        });
        const enableWorkflowsTool = defineTool(ENABLE_WORKFLOWS_TOOL, {
            ...ENABLE_WORKFLOWS_TOOL_SPEC,
            handler: async () => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(ENABLE_WORKFLOWS_TOOL);
                if (isSystemWorkflowManager) {
                    return failureToolResult(new WorkflowStoreError(
                        SYSTEM_WORKFLOW_LOCKED,
                        `${SYSTEM_WORKFLOW_LOCKED}: Workflows cannot be turned on in this system manager session.`,
                    ));
                }
                if (this.config.workflowContext === "none") {
                    return "Error: Workflows cannot be turned on in this session.";
                }
                if ((this.config.workflowContext ?? "on") === "on") {
                    return "Workflows are already on in this session: use workflow_definition. Nothing changed.";
                }
                const service = this.config.capabilityServices;
                if (!service?.enableWorkflows) return "Error: Workflows cannot be turned on in this session.";
                if (this.nativeAdmissionFence !== null) return ENABLE_WORKFLOWS_IN_PROGRESS;
                this.nativeAdmissionFence = ENABLE_WORKFLOWS_TOOL;
                let activated = false;
                try {
                    if (this.config.nativeSubagents === "sync") {
                        const tasks = (await this.copilotSession.rpc.tasks.list()).tasks;
                        if (this.nativeTaskCallsInFlight.size > 0
                            || tasks.some(task => task.type === "agent" && (task.status === "running" || task.status === "idle"))) {
                            return "Error: finish native tasks before turning Workflows on.";
                        }
                    }
                    await service.enableWorkflows();
                    activated = true;
                    turnState.pendingActions.push({ type: "completed", content: "Workflows turned on in this session.",
                        forceContinuePrompt: "Workflows are now on in this session: the Workflow tools and guidance are loaded. Continue the "
                            + "user's task; do not call enable_workflows again." });
                    return `${JSON.stringify({ workflows: "on" })}\n${acknowledgeTurnBoundary(ENABLE_WORKFLOWS_TOOL)}`;
                } catch (error) {
                    return failureToolResult(error);
                } finally {
                    if (!activated) this.nativeAdmissionFence = null;
                }
            },
        });
        const sendWorkflowInputTool = defineTool("send_workflow_input", {
            ...SEND_WORKFLOW_INPUT_TOOL_SPEC,
            handler: async (args: Record<string, unknown>) => {
                if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("send_workflow_input");
                if (!controlBridge?.sendWorkflowInput) return "Error: send_workflow_input is not available in this session.";
                // A failure the bridge did not answer is still answered with its code and reason (batch 7, n-3).
                try { return await controlBridge.sendWorkflowInput(args ?? {}); } catch (error) { return workflowToolErrorPayload(error); }
            },
        });
        // Workflow request states: a turn whose bridge can answer a request gets the tool; a session declared it
        // (workflowMilestoneTurn) always has a handler, which refuses without the bridge rather than leave the call unanswered.
        const respondSessionRequestTools: Tool<any>[] = controlBridge?.respondSessionRequest || this.config.workflowMilestoneTurn === true
            ? [defineTool(RESPOND_SESSION_REQUEST_TOOL, {
                ...RESPOND_SESSION_REQUEST_TOOL_SPEC,
                handler: async (args: Record<string, unknown>) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(RESPOND_SESSION_REQUEST_TOOL);
                    if (!controlBridge?.respondSessionRequest) return `Error: ${RESPOND_SESSION_REQUEST_TOOL} is not available in this session.`;
                    // Re-check S-SF-F3: a failure of the bridge is the tool's coded answer, never the error's own text.
                    try {
                        return await controlBridge.respondSessionRequest(args ?? {});
                    } catch (error) {
                        return workflowRespondFailure(error);
                    }
                },
            })]
            : [];
        // Workflow agent states: only an agent state's child, on a turn whose bridge can complete it, gets the tool; a
        // session declared it (workflowAgentChild) always has a handler, which refuses without the bridge.
        const completeWorkflowNodeTools: Tool<any>[] = controlBridge?.completeWorkflowNode || this.config.workflowAgentChild === true
            ? [
                defineTool(COMPLETE_WORKFLOW_NODE_TOOL, {
                    ...COMPLETE_WORKFLOW_NODE_TOOL_SPEC,
                    handler: async (args: Record<string, unknown>) => {
                        if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(COMPLETE_WORKFLOW_NODE_TOOL);
                        if (!controlBridge?.completeWorkflowNode) return `Error: ${COMPLETE_WORKFLOW_NODE_TOOL} is not available in this session.`;
                        // Adversarial review R2-RT-3: a failure of the bridge is the tool's coded answer, never the error's own text.
                        try {
                            return await controlBridge.completeWorkflowNode(args ?? {});
                        } catch (error) {
                            return workflowCompletionFailure(error);
                        }
                    },
                }),
                defineTool(WORKFLOW_CHILD_WORKFLOWS_TOOL, {
                    ...CHILD_WORKFLOWS_TOOL_SPEC,
                    handler: async (args: Record<string, unknown>) => {
                        if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary(WORKFLOW_CHILD_WORKFLOWS_TOOL);
                        if (!controlBridge?.childWorkflows) return `Error: ${WORKFLOW_CHILD_WORKFLOWS_TOOL} is not available in this session.`;
                        return await controlBridge.childWorkflows(args ?? {});
                    },
                }),
            ]
            : [];

        const subAgentToolsForTurn = isServiceSession
            ? []
            : isReadOnlyTuner
                ? [checkAgentsTool, listSessionsTool]
                : [
                    spawnAgentTool,
                    workflowDefinitionTool,
                    spawnWorkflowTool,
                    updateWorkflowTool,
                    readWorkflowTool,
                    sendWorkflowInputTool,
                    enableWorkflowsTool,
                    ...respondSessionRequestTools,
                    ...completeWorkflowNodeTools,
                    messageAgentTool,
                    checkAgentsTool,
                    waitForAgentsTool,
                    listSessionsTool,
                    completeAgentTool,
                    cancelAgentTool,
                    stopAgentTurnTool,
                    deleteAgentTool,
                ];

        // create_agent_session: DECLARED in the manager bundle (which is
        // identity-gated), REAL handler wired here, where the control bridge
        // exists. Appended last so it replaces the bundle's stub in the
        // handler map. Only a manager agent declares it, so a session without
        // the declaration never sees the tool even though the handler is
        // present.
        // Omit `toolsSandbox` from the parameter schema when
        // the ToolsSandbox gate is off, while NEVER stripping an explicit caller
        // `args.toolsSandbox` so the bridge refuses it instead of creating a Worker child.
        const offerToolsSandboxSelection = this.config.offerToolsSandboxTools === true;
        const createAgentSessionForTurn: Tool<any>[] = (!isServiceSession && isManagerSession && controlBridge?.createAgentSession)
            ? [defineTool("create_agent_session", {
                description: "Create a TOP-LEVEL session running an agent (see the declaration in the manager bundle).",
                parameters: {
                    type: "object",
                    properties: {
                        agent_name: { type: "string" },
                        prompt: { type: "string" },
                        title: { type: "string" },
                        model: { type: "string" },
                        reasoning_effort: {
                            type: "string",
                            enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
                        },
                        test_of: { type: "string" },
                        key: { type: "string" },
                        ...(offerToolsSandboxSelection ? { toolsSandbox: TOOLS_SANDBOX_SELECTION_SCHEMA } : {}),
                    },
                    required: ["agent_name"],
                },
                handler: async (args: {
                    agent_name: string;
                    prompt?: string;
                    title?: string;
                    model?: string;
                    reasoning_effort?: ReasoningEffort;
                    test_of?: string;
                    key?: string;
                    toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
                }) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("create_agent_session");
                    const reasoningEffort = args.reasoning_effort ? normalizeReasoningEffort(args.reasoning_effort) : undefined;
                    if (args.reasoning_effort && !reasoningEffort) {
                        return "Error: reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max.";
                    }
                    return await controlBridge.createAgentSession!({
                        ...args,
                        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
                    });
                },
            })]
            : [];

        const messageAgentSessionForTurn: Tool<any>[] = (!isServiceSession && isManagerSession && controlBridge?.messageAgentSession)
            ? [defineTool("message_agent_session", {
                description: "Send a message to a session as its user (see the declaration in the manager bundle).",
                parameters: {
                    type: "object",
                    properties: {
                        session_id: { type: "string" },
                        message: { type: "string" },
                    },
                    required: ["session_id", "message"],
                },
                handler: async (args: { session_id: string; message: string }) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("message_agent_session");
                    return await controlBridge.messageAgentSession!(args);
                },
            })]
            : [];

        const manageAgentSessionForTurn: Tool<any>[] = (!isServiceSession && isManagerSession && controlBridge?.manageAgentSession)
            ? [defineTool("manage_agent_session", {
                description: "Complete, cancel or delete a session (see the declaration in the manager bundle).",
                parameters: {
                    type: "object",
                    properties: {
                        session_id: { type: "string" },
                        action: { type: "string", enum: ["complete", "cancel", "delete"] },
                        reason: { type: "string" },
                    },
                    required: ["session_id", "action"],
                },
                handler: async (args: { session_id: string; action: string; reason?: string }) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("manage_agent_session");
                    return await controlBridge.manageAgentSession!(args);
                },
            })]
            : [];

        // Session workspaces: set_session_workspace and get_session_workspace,
        // only where session-manager declared them.
        // One set_session_workspace call: merge, check, and accept or refuse.
        const setSessionWorkspaceOnce = async (args: { root?: string; folder?: string; clear?: boolean; extra?: Record<string, unknown> }): Promise<string> => {
            // Any answer but "accepted" lets the model work on, so the
            // mark the deny hook set for this call is dropped.
            const refuse = (message: string) => {
                turnState.workspaceChangeRequested = false;
                return message;
            };
            if (hasTerminalTurnBoundary(turnState)) return refuse(blockedAfterTurnBoundary("set_session_workspace"));
            if (!controlBridge?.checkWorkspace) return refuse("Error: set_session_workspace is unavailable in this session.");
            // The record with any change accepted earlier in this turn.
            const current = turnState.workspaceDraft !== undefined ? turnState.workspaceDraft : (this.config.workspace ?? null);
            const merged = mergeWorkspaceChange(current, args ?? {});
            if (!merged.ok) return refuse(`Error: ${merged.code}: ${merged.message}`);
            const next = merged.next;
            if (this.config.toolsSandboxManaged && next) {
                const managedExtra = validateManagedWorkspaceExtraNames(next);
                if (!managedExtra.ok) return refuse(`Error: ${managedExtra.code}: ${managedExtra.message}`);
            }
            if (sameWorkspace(current, next)) {
                return refuse(`No change: the workspace is already ${describeWorkspaceForModel(current)}. Continue your task.`);
            }
            const sandbox = this.config.toolsSandboxManaged;
            let restartsNote = SANDBOX_RESTARTS_NOTE;
            if (sandbox?.bindingKind === "shared") return refuse(`Error: WORKSPACE_FORBIDDEN: ${SHARED_SANDBOX_FOLDERS_MESSAGE}`);
            if (sandbox) {
                const change = await sandbox.checkNewFolders?.(next);
                const running = foldersBusyMessage(change?.running ?? []);
                if (running) {
                    return refuse(`Error: WORKSPACE_BUSY: ${running}. Wait for them or stop them, then call set_session_workspace again.`);
                }
                if (change?.restarts === false) restartsNote = "The sandbox has these folders already and keeps running.";
            }
            // A running shell may be using a folder this call takes
            // away; adding extra folders takes nothing away.
            if (merged.changesWorkingFolder || merged.removed.length > 0 || merged.replaced.length > 0) {
                const busy = await this.activeBackgroundTasks().catch(() => []);
                if (busy.length > 0) {
                    return refuse(`Error: WORKSPACE_BUSY: ${busy.length} background task(s) are running (${busy.map((t) => `${t.type} ${t.id}`).join(", ")}). `
                        + "Stop them first, then call set_session_workspace again.");
                }
            }
            const changedExtras = [...merged.added, ...merged.replaced];
            // Of this turn: a session that stays open can have got a clone since it was opened.
            const sandboxFiles = sandbox?.artifacts?.sandboxFiles;
            if (sandboxFiles && next) {
                const problem = await readyNewFolders(sandboxFiles, [
                    ...(merged.changesWorkingFolder && next.root ? [{ root: next.root, folder: next.folder }] : []),
                    ...changedExtras.map((name) => ({ extra: name, root: next.extra![name].root, folder: next.extra![name].folder })),
                ], loadCaller()).catch((error: any) => {
                    if (turnState.commands?.signal.aborted) throw error;
                    return `WORKSPACE_UNAVAILABLE: ${error?.message ?? error}`;
                });
                if (problem) return refuse(`Error: ${problem}`);
            }
            if (merged.changesWorkingFolder) {
                let path: string | null = null;
                let extraPaths: Record<string, string> = {};
                if (next) {
                    // The new working folder, and the extra folders this
                    // turn has not attached yet.
                    const checked = await controlBridge.checkWorkspace({ workspace: next, extras: changedExtras })
                        .catch((error: unknown) => ({ ok: false as const, code: "WORKSPACE_ATTACH_FAILED", message: String((error as Error)?.message ?? error) }));
                    if (!checked.ok) return refuse(`Error: ${checked.code}: ${checked.message}`);
                    path = checked.path;
                    // Folders attached earlier in this turn keep their paths.
                    extraPaths = {
                        ...Object.fromEntries(Object.entries(turnState.workspaceDraftPaths ?? {}).filter(([name]) => Boolean(next.extra?.[name]))),
                        ...Object.fromEntries(checked.extras.map((extra) => [extra.name, extra.path])),
                    };
                    if (this.config.toolsSandboxManaged?.sandboxOs === "windows") {
                        const overlap = findOverlappingWorkerRoots(
                            [path, ...Object.values(extraPaths)].filter((p): p is string => typeof p === "string" && p.length > 0),
                        );
                        if (overlap) {
                            return refuse(
                                `Error: INVALID_INPUT: Windows ToolsSandbox session cannot attach nested or case-colliding workspace folders ("${overlap[0]}" and "${overlap[1]}"); configure disjoint folders.`,
                            );
                        }
                    }
                }
                // The record already holds the extra-folder changes
                // accepted earlier in this turn.
                turnState.queuedActions = turnState.queuedActions.filter((action) => action.type !== "set_workspace_extra");
                turnState.workspaceDraft = next;
                turnState.pendingActions.push({
                    type: "set_workspace", workspace: next, path,
                    ...(Object.keys(extraPaths).length > 0 ? { extraPaths } : {}),
                });
                const oldPath = this.config.workspaceAttach?.path ?? this.config.workingDirectory ?? "the current working directory";
                return `Workspace change accepted: ${describeWorkspaceForModel(next)}.\n`
                    + `[SYSTEM: set_session_workspace acknowledged. You are still in ${oldPath}. `
                    + `The working directory becomes ${path ?? "the default working directory"} only after this turn ends. `
                    + (sandbox ? `${restartsNote} ` : "")
                    + "Do not edit or run anything now. Stop and end your turn.]";
            }
            // Extra folders only (section 4.10): the new ones are
            // attached now and the turn goes on. The orchestration
            // stores the change when the turn ends.
            let attached: Array<{ name: string; path: string; readOnly?: boolean }> = [];
            if (changedExtras.length > 0 && next) {
                const checked = await controlBridge.checkWorkspace({ workspace: next, extras: changedExtras, skipWorkingFolder: true })
                    .catch((error: unknown) => ({ ok: false as const, code: "WORKSPACE_ATTACH_FAILED", message: String((error as Error)?.message ?? error) }));
                if (!checked.ok) return refuse(`Error: ${checked.code}: ${checked.message}`);
                attached = checked.extras;
                if (this.config.toolsSandboxManaged?.sandboxOs === "windows") {
                    const effectiveExtras: Record<string, string> = {
                        ...Object.fromEntries(
                            (this.config.workspaceAttach?.extras ?? [])
                                .filter((e) => !merged.removed.includes(e.name))
                                .map((e) => [e.name, e.path]),
                        ),
                        ...Object.fromEntries(
                            Object.entries(turnState.workspaceDraftPaths ?? {}).filter(([name]) => !merged.removed.includes(name)),
                        ),
                        ...Object.fromEntries(attached.map((extra) => [extra.name, extra.path])),
                    };
                    const activePaths = [
                        this.config.workspaceAttach?.path,
                        ...Object.values(effectiveExtras),
                    ].filter((p): p is string => typeof p === "string" && p.length > 0);
                    const overlap = findOverlappingWorkerRoots(activePaths);
                    if (overlap) {
                        return refuse(
                            `Error: INVALID_INPUT: Windows ToolsSandbox session cannot attach nested or case-colliding workspace folders ("${overlap[0]}" and "${overlap[1]}"); configure disjoint folders.`,
                        );
                    }
                }
            }
            turnState.workspaceChangeRequested = false;
            turnState.workspaceDraft = next;
            turnState.workspaceDraftPaths = {
                ...Object.fromEntries(Object.entries(turnState.workspaceDraftPaths ?? {}).filter(([name]) => !merged.removed.includes(name))),
                ...Object.fromEntries(attached.map((extra) => [extra.name, extra.path])),
            };
            turnState.queuedActions.push({
                type: "set_workspace_extra",
                extra: merged.extraPatch,
                path: this.config.workspaceAttach?.path ?? null,
                ...(attached.length > 0 ? { extraPaths: Object.fromEntries(attached.map((extra) => [extra.name, extra.path])) } : {}),
            });
            const lines = [
                ...attached.map((extra) => `${merged.added.includes(extra.name) ? "Added" : "Replaced"}: ${extra.name} at ${extra.path}${extra.readOnly ? " (read-only)" : ""}`),
                ...merged.removed.map((name) => `Removed: ${name} (released after this turn)`),
            ];
            if (sandbox) {
                turnState.pendingActions.push({ type: "completed", content: "Changed the extra folders.",
                    forceContinuePrompt: "The extra folders of this session changed. Continue the user's task." });
                return `Extra folders changed.\n${lines.join("\n")}\n`
                    + `[SYSTEM: The sandbox has the new folders only after this turn ends. ${restartsNote} `
                    + "Do not edit or run anything now. Stop and end your turn.]";
            }
            return `Extra folders changed.\n${lines.join("\n")}\n`
                + "[SYSTEM: The new folders are ready now; use their full paths. The working directory is unchanged. Continue your task.]";
        };
        const workspaceToolsForTurn: Tool<any>[] = this.config.workspaceTools ? [
            // Section 4.12: an agent from a file. The CLI takes its agents when
            // a session starts or resumes, so the turn ends and the next one
            // has it.
            defineTool("load_agent", {
                ...LOAD_AGENT_TOOL_SPEC,
                handler: async (args: { path?: string; unload?: string }) => {
                    if (hasTerminalTurnBoundary(turnState)) return blockedAfterTurnBoundary("load_agent");
                    if (args?.unload !== undefined) {
                        const dropped = await this.unloadByPath("agent", args.unload);
                        if (!dropped.ok) return `Error: ${dropped.error}`;
                        turnState.pendingActions.push({ type: "completed", content: `Unloaded agent ${args.unload}.`,
                            forceContinuePrompt: `The agent "${args.unload}" was unloaded; the task tool no longer offers it. Continue the user's task.` });
                        return `Unloaded agent "${args.unload}".\n${acknowledgeTurnBoundary("load_agent")}`;
                    }
                    const loaded = await this.loadByPath("agent", args?.path, loadCaller());
                    if (!loaded.ok) return `Error: ${loaded.error}`;
                    const native = this.canAdmitNativeTask();
                    turnState.pendingActions.push({ type: "completed", content: `Loaded agent ${loaded.name}.`,
                        forceContinuePrompt: `The agent "${loaded.name}" was loaded from ${loaded.absolute}. `
                            + (native ? `Run it through the task tool (agent_type "${loaded.name}"). If the task tool does not offer it, get_session_workspace says why. ` : "")
                            + "Continue the user's task." });
                    return `Loaded agent "${loaded.name}" from ${loaded.absolute}.`
                        + (native ? "" : " Agents run as native tasks, which are off for this session, so the task tool cannot run it here.")
                        + `\n${acknowledgeTurnBoundary("load_agent")}`;
                },
            }),
            defineTool("set_session_workspace", {
                ...SET_SESSION_WORKSPACE_TOOL_SPEC,
                // One call at a time, in order: each merges into the record the
                // call before it left (the draft), even if the CLI runs the
                // handlers of one model message side by side.
                handler: (args: { root?: string; folder?: string; clear?: boolean; extra?: Record<string, unknown> }) => {
                    const run = (turnState.workspaceQueue ?? Promise.resolve()).then(() => setSessionWorkspaceOnce(args));
                    turnState.workspaceQueue = run.catch(() => undefined);
                    return run;
                },
            }),
            defineTool("get_session_workspace", {
                ...GET_SESSION_WORKSPACE_TOOL_SPEC,
                handler: async () => {
                    const attach = this.config.workspaceAttach;
                    if (!this.config.workspace && attach?.managedSandboxPinned) {
                        const pinnedExtras = (attach.extras ?? []).map((extra) => ({
                            name: extra.name,
                            root: extra.root,
                            folder: extra.folder ?? null,
                            required: extra.required,
                            path: extra.path as string | null,
                            status: "attached",
                            ...(extra.readOnly ? { readOnly: true } : {}),
                        })).concat((attach.extrasUnavailable ?? []).map((missing) => ({
                            name: missing.name,
                            root: missing.root,
                            folder: missing.folder ?? null,
                            required: false,
                            path: null,
                            status: "unavailable",
                            error: `${missing.code}: ${missing.message}`,
                        })));
                        return JSON.stringify({
                            workspace: {
                                schema: 1,
                                root: attach.root,
                                ...(attach.workingFolder ? { folder: attach.workingFolder } : {}),
                            },
                            path: attach.path,
                            ...(attach.readOnly ? { readOnly: true } : {}),
                            revision: attach.revision ?? null,
                            ...(pinnedExtras.length > 0 ? { extra: pinnedExtras } : {}),
                            ...(this.config.workspaceAdoption
                                ? { adopted: { agents: this.config.workspaceAdoption.agents, skills: this.config.workspaceAdoption.skills } }
                                : {}),
                        });
                    }
                    // Extra folders (section 4.10), as attached for this turn.
                    const extras = Object.entries(this.config.workspace?.extra ?? {}).map(([name, extra]) => {
                        const attached = attach?.extras?.find((one) => one.name === name);
                        const missing = attach?.extrasUnavailable?.find((one) => one.name === name);
                        return {
                            name,
                            root: extra.root,
                            folder: extra.folder ?? null,
                            required: isRequiredWorkspaceExtra(extra),
                            path: attached?.path ?? null,
                            status: attached ? "attached" : missing ? "unavailable" : "not attached",
                            ...(attached?.readOnly ? { readOnly: true } : {}),
                            ...(missing ? { error: `${missing.code}: ${missing.message}` } : {}),
                        };
                    });
                    return JSON.stringify({
                        workspace: this.config.workspace ?? null,
                        path: this.config.workspace ? attach?.path ?? null : null,
                        ...(this.config.workspace && attach?.readOnly ? { readOnly: true } : {}),
                        revision: this.config.workspace ? attach?.revision ?? null : null,
                        ...(extras.length > 0 ? { extra: extras } : {}),
                        // A change accepted in this turn and stored when it ends.
                        ...(turnState.workspaceDraft !== undefined
                            ? { pending: { workspace: turnState.workspaceDraft, extraPaths: turnState.workspaceDraftPaths ?? {} } }
                            : {}),
                        // What this turn's CLI session adopted from the checkout (section 4.6).
                        ...(this.config.workspace && this.config.workspaceAdoption
                            ? { adopted: { agents: this.config.workspaceAdoption.agents, skills: this.config.workspaceAdoption.skills } }
                            : {}),
                        ...(this.config.workspaceHomeAway ? {
                            defaults: { workingFolder: {
                                root: this.config.resolvedWorkspaceDefaults?.workingFolder?.root ?? null, path: null, status: "unavailable",
                                error: `${this.config.workspaceHomeAway.code}: ${this.config.workspaceHomeAway.message}`,
                            } },
                        } : {}),
                        // Section 4.11: the deployment's default folders, as attached for
                        // this turn. They are not part of the record above.
                        ...(attach && (attach.homeIsWorkingFolder || attach.defaultExtras?.length) ? {
                            defaults: {
                                ...(attach.homeIsWorkingFolder ? { workingFolder: { root: attach.root, path: attach.path } } : {}),
                                extra: (attach.defaultExtras ?? []).map((name) => {
                                    const attached = attach.extras?.find((one) => one.name === name);
                                    const missing = attach.extrasUnavailable?.find((one) => one.name === name);
                                    return {
                                        name,
                                        root: attached?.root ?? missing?.root ?? null,
                                        path: attached?.path ?? null,
                                        status: attached ? "attached" : missing ? "unavailable" : "not attached",
                                        ...(attached?.readOnly ? { readOnly: true } : {}),
                                        ...(missing ? { error: `${missing.code}: ${missing.message}` } : {}),
                                    };
                                }),
                                note: "Folders the deployment gives every session. Your own folder is the working folder when none is set, else extra folder \"home\".",
                            },
                        } : {}),
                        ...(this.config.workspaceAdoption?.personal ? { adoptedFromYourFolder: this.config.workspaceAdoption.personal } : {}),
                        ...(this.config.workspaceAdoption?.sandbox ? { adoptedFromSandboxFolder: this.config.workspaceAdoption.sandbox } : {}),
                        ...(this.config.workspaceAdoption?.loaded ? { loaded: this.config.workspaceAdoption.loaded } : {}),
                        // Agents and skills left out this turn, and why (a name clash, a
                        // file that is gone, a folder that is not attached).
                        // Entries with the same reason are grouped, so a repo whose
                        // agents all pin a model shows one line, not one per agent.
                        ...(this.config.workspaceAdoption?.skipped?.length ? { skipped: groupSkipped(this.config.workspaceAdoption.skipped).slice(0, 20) } : {}),
                    });
                },
            }),
        ] : [];

        const allTools: Tool<any>[] = [
            ...wrappedUserTools,
            ...systemToolsForTurn,
            ...providerToolsForTurn,
            ...subAgentToolsForTurn,
            ...createAgentSessionForTurn,
            ...messageAgentSessionForTurn,
            ...manageAgentSessionForTurn,
            ...workspaceToolsForTurn,
        ];
        // Workflow real-agent test runs: a session
        // in a test run's agent state subtree runs no framework tool; each call is intercepted for the test to answer.
        const workflowTestToolCall = controlBridge?.workflowTestToolCall;
        return workflowTestToolCall
            ? interceptWorkflowTestTools(allTools, (tool, args) => workflowTestToolCall(tool, args), failureToolResult)
            : allTools;
    }

    /** A one-use binding created by the live script executor, not by RPC arguments. */
    bindWorkflowToolInvocation(toolCallId: string, toolName: string, provenance?: WorkflowScriptInvocation, signal?: AbortSignal): () => void {
        if (!toolCallId || !toolName || this.workflowToolInvocations.has(toolCallId)
            || (provenance && (provenance.kind !== "script" || provenance.workflowSessionId !== this.sessionId
                || !provenance.runId || !provenance.nodeExecutionId || !provenance.stateId))) {
            throw new Error("Invalid or duplicate Workflow script invocation binding.");
        }
        const bound = provenance ? Object.freeze({ kind: "script" as const, workflowSessionId: this.sessionId,
            runId: provenance.runId, nodeExecutionId: provenance.nodeExecutionId, stateId: provenance.stateId }) : undefined;
        const lifetime = new AbortController();
        const callSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        const offExit = this.runtimeWatch?.onExit(exit => lifetime.abort(new Error(copilotRuntimeExitMessage(exit))));
        const binding = { toolName, provenance: bound, signal: callSignal };
        this.workflowToolInvocations.set(toolCallId, binding);
        let released = false;
        // Admission is consumed at handler entry; its lifetime must remain cancellable until release.
        return () => {
            if (released) return;
            released = true;
            if (this.workflowToolInvocations.get(toolCallId) === binding) this.workflowToolInvocations.delete(toolCallId);
            offExit?.();
            lifetime.abort(new Error("The Workflow tool call ended."));
        };
    }

    /**
     * Reuse the same data-tool handlers without a conversational turn or model send.
     * The caller supplies declarations already restricted to the captured tool ceiling.
     * `controlToolBridge` is a Workflow script's canvas bridge (D3): the five script canvas
     * handlers run with it, and a canvas result that is JSON object text reaches the script as the object.
     */
    async prepareWorkflowTools(
        allowedNames: ReadonlySet<string>,
        overrides: Map<string, (args: Record<string, unknown>) => Promise<unknown>>,
        opts?: { controlToolBridge?: CanvasOperations },
    ): Promise<void> {
        const state: TurnState = {
            pendingActions: [], queuedActions: [], session: this.copilotSession,
            waitThreshold: this.config.waitThreshold ?? 30,
        };
        // Only the canvas handlers get the bridge: other handlers treat any bridge as a live turn's.
        const canvasBridge = opts?.controlToolBridge;
        const bridgedCanvasTools = canvasBridge
            ? new Map(this.buildToolHandlers(state, { controlToolBridge: canvasBridge as unknown as NonNullable<TurnOptions["controlToolBridge"]> })
                .filter(tool => WORKFLOW_SCRIPT_CANVAS_TOOLS.includes(tool.name)).map(tool => [tool.name, tool] as const))
            : null;
        const tools = this.buildToolHandlers(state, undefined, true).filter(tool => allowedNames.has(tool.name)).map(unbridged => {
            const tool = bridgedCanvasTools?.get(unbridged.name) ?? unbridged;
            const handler = overrides.get(tool.name) ?? tool.handler;
            if (!handler) throw new Error(`Workflow tool '${tool.name}' has no handler.`);
            return { ...tool, handler: async (args: Record<string, unknown>, invocation: Parameters<NonNullable<typeof tool.handler>>[1]) => {
                const result = workflowScriptCanvasResult(tool.name, await handler(args, invocation));
                if (state.pendingActions.length || state.queuedActions.length) {
                    throw new Error(`Workflow tool '${tool.name}' attempted conversational control.`);
                }
                if (result !== null && typeof result === "object" && !("resultType" in result)) {
                    return { resultType: "success" as const, textResultForLlm: JSON.stringify(result), structuredContent: result };
                }
                return result;
            } };
        });
        // The pinned SDK keeps handler registration separate from RPC declarations.
        const handlerRegistry = this.copilotSession as CopilotSession & { registerTools(tools: Tool<any>[]): void };
        if (typeof handlerRegistry.registerTools !== "function") throw new Error("Copilot handler registration is unavailable.");
        handlerRegistry.registerTools(tools);
        await this.copilotSession.rpc.tools.initializeAndValidate();
    }

    getWorkflowToolSession(): CopilotSession {
        return this.copilotSession;
    }

    /** Milliseconds until the time limit of the running turn. */
    private turnTimeLeft(): number {
        const limit = this.config.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
        return limit > 0 ? (this.activeTurn?.startedAt ?? Date.now()) + limit - Date.now() : Infinity;
    }

    /** The turn runs again soon, and must not meet its commands. */
    private async endAtTimeLimit(): Promise<Extract<TurnResult, { type: "error" }>> {
        if (this.activeTurn) await this.endSandboxCommandsOfTurn(this.activeTurn);
        return { type: "error", message: "Copilot was taking too long to process and was killed." };
    }

    private async _runTurnWithState(prompt: string, turnState: TurnState, opts?: TurnOptions): Promise<TurnResult> {
        if (this.config.workflowAgentChild && (opts?.turnIndex ?? 0) === 0 && this.config.workflowStartupRequiredTool) {
            opts = { ...opts, requiredTool: this.config.workflowStartupRequiredTool };
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla StartModel
        // For managed sessions ONLY (`null` sessions never enter this branch): reconcile
        // any outstanding interrupted calls and running job trees BEFORE starting model inference.
        const recoveredNotes: string[] = [];
        if (this.config.toolsSandboxManaged) {
            let reconciliation: Awaited<ReturnType<NonNullable<typeof this.config.toolsSandboxManaged>["reconcileBeforeTurn"]>>;
            // A Stop is held until the prompt is sent, so a wait for a command that still runs has to ask for it.
            const stopReason = (): string | null => this.stopRequest?.reason ?? opts?.turnControl?.heldStop() ?? null;
            const cut = (): boolean => opts?.mayStillSend?.() === false;
            const timeIsOver = (): boolean => this.turnTimeLeft() <= 0;
            const stopped = (): TurnResult | null => {
                const reason = stopReason();
                if (reason === null) return null;
                this.closeSteerGate();
                this.stopRequest ??= { reason, requestedAt: Date.now() };
                return { type: "stopped", reason };
            };
            try {
                reconciliation = await this.config.toolsSandboxManaged.reconcileBeforeTurn(turnState.commands?.signal, () => cut() || stopReason() !== null || timeIsOver(),
                    this.sandboxTurnId({ turnIndex: opts?.turnIndex ?? -1, ...(opts?.turnName ? { turnName: opts.turnName } : {}) }));
            } catch (reconErr: any) {
                const stop = cut() ? null : stopped();
                if (stop) return stop;
                // Any ToolsSandbox refusal from reconcileBeforeTurn
                // (e.g. SANDBOX_DETACHED, PROFILE_UNAVAILABLE, SANDBOX_BINDING_MISSING) returns a
                // structured blocked TurnResult rather than escaping as a raw activity failure.
                // Database errors are not ToolsSandboxError/ToolsSandboxProviderError and still throw.
                if (isToolsSandboxProviderError(reconErr) || isToolsSandboxError(reconErr)) {
                    return {
                        type: "error",
                        message: reconErr.message || String(reconErr),
                        retryable: reconErr.retryable === true,
                        events: [],
                    } as any;
                }
                throw reconErr;
            }
            // The next worker waits for the command. A Stop does not.
            if (cut()) return { type: "cancelled" };
            const stop = stopped();
            if (stop) return stop;
            if (timeIsOver()) return await this.endAtTimeLimit();
            if (reconciliation.blocked) {
                return { type: "error", message: "STALE_EPOCH: Sandbox channel lease is held by another worker.", retryable: true, events: [] } as any;
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla StartModel
            // A turn whose name already has calls starts again. Its earlier attempt is not in the conversation, so the model gets
            // the list of what that attempt already ran, and goes on from there. Nobody has to write a message.
            // The same for a turn that failed for good, and for one that worked on a held prompt of this turn.
            const listedTurns = opts?.turnName ? [opts.turnName, ...opts.earlierTurnNames ?? []] : [];
            const earlierCalls = listedTurns.length > 0 ? await this.config.toolsSandboxManaged.callsOfTurns?.(listedTurns) : undefined;
            const listed = earlierCalls && describeEarlierCalls(earlierCalls);
            if (listed) recoveredNotes.push(listed);
            // The tool that this turn must use already did its work, also if the list is too short to show it: nobody asks for it once more.
            if (listed && opts?.turnName && opts.requiredTool
                && (await this.config.toolsSandboxManaged.callsOfTurns!([opts.turnName], opts.requiredTool)).calls.some(callSucceeded)) {
                opts = { ...opts, requiredTool: undefined };
            }
            // A call of another turn: the prompt is new, and it gets the result of the call.
            const ofOtherTurns = reconciliation.resolved.filter((e) => !listed || !listedTurns.includes(e.turnId ?? ""));
            const neverRan = ofOtherTurns.filter((e) => e.didNotStart);
            if (neverRan.length > 0) {
                recoveredNotes.push([
                    `[RECOVERED_MANAGED_TOOL_OUTCOMES] An earlier turn was interrupted before it could run ${neverRan.map((e) => `${e.toolName}(${e.callId})`).join(", ")}. Nothing of it ran, and nothing of it will.`,
                    "[/RECOVERED_MANAGED_TOOL_OUTCOMES]",
                ].join("\n"));
            }
            const block = (text: string): string => `[RECOVERED_MANAGED_TOOL_OUTCOMES] ${text}\n[/RECOVERED_MANAGED_TOOL_OUTCOMES]`;
            const mayStillRun = reconciliation.runningCalls ?? [];
            for (const e of ofOtherTurns) if (e.wasCut && !mayStillRun.some((call) => call.callId === e.callId)) recoveredNotes.push(block(`${e.toolName}(${e.callId}) of an earlier turn: ${e.error}`));
            for (const call of mayStillRun) recoveredNotes.push(block(describeMayStillRun(call)));
            const fromEarlierTurns = ofOtherTurns.filter((e) => !e.didNotStart && !e.wasCut);
            if (fromEarlierTurns.length > 0) {
                // The tool's text alone can read like good output, so a failure is always named here.
                const toolFailed = (e: ReconciledCallEntry): boolean =>
                    e.status === "completed" && recoveredToolResult(e).resultType !== "success";
                const statusOf = (e: ReconciledCallEntry): string => [
                    e.status,
                    ...(toolFailed(e) ? ["tool failed"] : []),
                    ...(e.outcome?.exitCode !== undefined ? [`exit code ${e.outcome.exitCode}`] : []),
                ].join(", ");
                const textOf = (e: ReconciledCallEntry): string => recoveredToolResult(e).textResultForLlm;

                if (fromEarlierTurns.some((e) => e.executionClass === "write")) {
                    const recoveredSummary = fromEarlierTurns.map((e) => `${e.toolName}(${e.callId}): ${statusOf(e)}: ${textOf(e)}`).join("\n");
                    recoveredNotes.push([
                        `[RECOVERED_MANAGED_TOOL_OUTCOMES] A tool call from an earlier interrupted turn finished while you were away. It already ran; do not run it again. Use its result: ${recoveredSummary}`,
                        "[/RECOVERED_MANAGED_TOOL_OUTCOMES]",
                    ].join("\n"));
                } else {
                    // Distinguish completed, failed, cancelled, and still-running statuses accurately.
                    const describe = (e: ReconciledCallEntry): string => {
                        if (toolFailed(e)) return "completed, tool failed. Its answer:";
                        if (e.status === "completed") {
                            return recoveredToolResult(e).binaryResultsForLlm?.length
                                ? "completed; its image is not included here, so call the tool again to see it."
                                : "completed — use the recovered result directly.";
                        }
                        if (e.status === "failed") return "failed before or during execution.";
                        return `${e.status}.`;
                    };
                    recoveredNotes.push([
                        "[RECOVERED_MANAGED_TOOL_OUTCOMES]",
                        "Recovered managed sandbox read call status from the interrupted turn:",
                        ...fromEarlierTurns.map((e) => `${e.toolName}(${e.callId}): ${describe(e)}\n${textOf(e)}`),
                        "[/RECOVERED_MANAGED_TOOL_OUTCOMES]",
                    ].join("\n"));
                }
            }
        }
        const durableSessionId = this.sessionId;
        const allTools = this.buildToolHandlers(turnState, opts);

        let missingRequiredTool: string | undefined;
        if (this.config.workflowAgentChild && (opts?.requiredTool || opts?.workflowRequiredTools?.length)) {
            await this.copilotSession.rpc.tools.initializeAndValidate();
            const metadata = await this.copilotSession.rpc.tools.getCurrentMetadata();
            const required = [...new Set([...(opts.workflowRequiredTools ?? []), ...(opts.requiredTool ? [opts.requiredTool] : [])])];
            missingRequiredTool = required.find(name => (this.config.workflowToolLimit
                && !this.config.workflowToolLimit.includes(name) && !this.config.workflowToolLimit.includes(`custom:${name}`))
                || !metadata.tools?.some(tool => tool.name === name));
        } else if (opts?.requiredTool && !allTools.some((tool: any) => tool.name === opts.requiredTool)) {
            missingRequiredTool = opts.requiredTool;
        }
        if (missingRequiredTool) {
            return {
                type: "error",
                message: this.workflowUnavailableTools.get(missingRequiredTool) ?? (`Required tool "${missingRequiredTool}" is not available in this session.`
                    + (this.config.workflowAgentChild && this.workflowDelegationRefusal
                        ? ` Passed tools were refused: ${this.workflowDelegationRefusal}` : "")),
                retryable: false,
                events: [],
            } as any;
        }

        const turnTools = this.config.toolsSandboxManaged
            ? boundWorkerTools(allTools, this.config.toolsSandboxManaged.catalog)
            : allTools;
        // Re-register tools for this turn (may have changed). Tool
        // *declarations* reach the CLI server via sessionConfig.tools at
        // create/resume; this call only refreshes the client-side handler map
        // so per-turn closures dispatch correctly. copilot-sdk 1.0.6 removed
        // registerTools from the public types (it was always @internal) but
        // ships it unchanged in dist/session.js — cast until a public
        // handler-refresh API exists.
        (this.copilotSession as any).registerTools(this.config.nativeSubagents === "sync"
            ? guardNativeExternalTools(turnTools, this.copilotSession.sessionId, this.config.nativeTaskAccess) : turnTools);

        // Collect the final assistant content and all events via on()
        let finalContent: string | undefined;
        type UsageMeta = { model?: string; outputTokens?: number; finishReason?: string };
        let stepUsage: UsageMeta | null = null, finalContentMeta: UsageMeta | null = null;
        let awaitingUsageForContent = false;
        const collectedEvents: CapturedEvent[] = [];
        this.activeTurnEmitDiagnostic = (eventType: string, data: Record<string, unknown>) => {
            const captured: CapturedEvent = { eventType, data };
            if (!TURN_RESULT_EXCLUDED_EVENT_TYPES.has(eventType)) collectedEvents.push(captured);
            if (opts?.onEvent) {
                try { opts.onEvent(captured); } catch {}
            }
        };
        if (this.pendingTranscriptRecovery) {
            const recovery = this.pendingTranscriptRecovery;
            this.pendingTranscriptRecovery = null;
            this.activeTurnEmitDiagnostic("session.transcript_recovered", {
                plannedBackupPath: recovery.plannedBackupPath,
                invalidLineNumbers: recovery.invalidLineNumbers,
                sessionStartMoved: recovery.sessionStartMoved,
            });
        }
        const unsubscribers: (() => void)[] = [];
        const toolEventMetadataByKey = new Map<string, { toolName?: string; arguments?: unknown }>();
        // Late tool-call argument pieces: assistant.tool_call_delta events that
        // arrive after their call's tool.execution_start. Reported once per
        // call at the end of the turn (issue #121: the CLI sent pieces late).
        const toolStartedAt = new Map<string, number>();
        const lateToolCallPieces = new Map<string, { toolName?: string; count: number; firstDelayMs: number; lastDelayMs: number; bytes: number }>();
        const trackLateToolCallPiece = (eventType: string, data: any): void => {
            const toolCallId = typeof data?.toolCallId === "string" ? data.toolCallId : "";
            if (!toolCallId) return;
            const now = Date.now();
            if (eventType === "tool.execution_start") {
                if (!toolStartedAt.has(toolCallId)) toolStartedAt.set(toolCallId, now);
                return;
            }
            const startedAt = toolStartedAt.get(toolCallId);
            if (startedAt === undefined) return;
            const delayMs = now - startedAt;
            const late = lateToolCallPieces.get(toolCallId)
                ?? { toolName: undefined, count: 0, firstDelayMs: delayMs, lastDelayMs: delayMs, bytes: 0 };
            if (!late.toolName && typeof data?.toolName === "string") late.toolName = data.toolName;
            late.count++;
            late.lastDelayMs = delayMs;
            try { late.bytes += Buffer.byteLength(JSON.stringify(data) ?? "", "utf8"); } catch {}
            lateToolCallPieces.set(toolCallId, late);
        };
        const reportLateToolCallPieces = (): void => {
            if (!opts?.trace) return;
            for (const [toolCallId, late] of lateToolCallPieces) {
                try {
                    opts.trace(
                        `[runTurn] session=${this.sessionId} tool call ${toolCallId} (${late.toolName ?? "unknown tool"}): `
                        + `${late.count} argument pieces arrived after the tool started, the first ${late.firstDelayMs} ms `
                        + `and the last ${late.lastDelayMs} ms after the start, ${late.bytes} bytes`,
                    );
                } catch {}
            }
        };
        let currentReasoning = "";
        let lastPublishedReasoning = "";
        let lastReasoningPublishAt = 0;
        let deferredSessionError: CapturedEvent | null = null;
        // The error that ended an accepted request for a shorter reply (typed as quietedEmptyAnswer below).
        let correctionError = null as CapturedEvent | null;
        // F-C3 (opts.quietEmptyAnswer): the empty-answer error of a root session's system-only turn, or of its turn that
        // answers only workflow notices that need no answer, held back until the
        // turn is over. It is dropped only when the turn made no tool call, sent no steer and has no content; otherwise
        // it is recorded as before.
        // (Typed by an assertion: it is set in the event handler, so its type must not narrow to null here.)
        let quietedEmptyAnswer = null as CapturedEvent | null;
        let initialV2MessageSource: "user" | "system" | `agent-${string}` | `automation-${string}` | undefined;
        let turnRanToEnd = false;
        // Review Q1 of the owner batch: answer text seen in this run, streamed (a nonempty delta) or final. A run that streamed
        // text and then got the empty-answer error was cut short, not empty: it is never quieted.
        let sawAnswerText = false as boolean;
        let stepProducedOutput = false as boolean;
        let lastStepFailedEmpty = false as boolean;
        const textEmittedToolCallRef: { current: { toolName: string; rawContent: string } | null } = { current: null };

        // Streaming progress + turn timing state.
        // Token-level deltas (`assistant.message_delta`,
        // `assistant.streaming_delta`, `assistant.reasoning_delta`) stay
        // ephemeral — see EPHEMERAL_TYPES in session-proxy.ts. We collapse
        // them into a coarse `assistant.streaming_progress` heartbeat so the
        // activity pane has a live signal during long generations without
        // flooding CMS. Also augment `assistant.turn_end` with `durationMs`
        // computed from the matching `assistant.turn_start` so the activity
        // formatter can render "[turn end] 4m 12s, 1843 chars".
        let turnStartedAtMs: number | null = null;
        let streamingDeltaCount = 0;
        let streamingDeltaChars = 0;
        const liveTurn = opts?.liveTurn && opts?.onEvent
            ? new LiveTurnCoalescer((payload) => {
                try {
                    opts.onEvent!({ eventType: "assistant.live_tick", data: payload });
                } catch {}
            })
            : null;
        const nativeTasks = this.config.nativeSubagents === "sync"
            ? new NativeTaskObserver(this.copilotSession as any, {
                turnIndex: opts?.turnIndex,
                // Which agent a task runs: a repo agent, or a loaded one (the
                // person's own, or loaded by path), so a viewer can name it.
                ...nativeTaskAgentMarks(this.config.workspaceAdoption),
                ...(this.config.activeCopilotSdkVersion === "v2"
                    && this.config.canonicalSdkModel
                    && this.config.sdkModelName
                    && this.config.canonicalSdkModel !== this.config.sdkModelName
                    ? {
                        catalogModel: (model: string) => model === this.config.canonicalSdkModel ? this.config.sdkModelName! : model,
                    }
                    : {}),
                emit: (event) => {
                    if (event.eventType !== "session.native_tasks_tick") collectedEvents.push(event);
                    try { opts?.onEvent?.(event); } catch {}
                },
            })
            : null;
        // SDK 2 has no tool.execution_partial_result: live shell output comes
        // as transient tool.shell_output chunks, which are never recorded. They
        // are coalesced per tool call into the partial-result events SDK 1
        // records (shell-output-coalescer.ts), so the activity view shows shell
        // output on both SDKs. Only live consumers and the CMS see them; they
        // carry no copied tool name or arguments (issue #121).
        const shellOutput = this.config.activeCopilotSdkVersion === "v2"
            ? new ShellOutputCoalescer(({ toolCallId, agentId, partialOutput }) => {
                const captured: CapturedEvent = agentId
                    ? { eventType: "native.tool.execution_partial_result", data: { toolCallId, partialOutput, durableSessionId, nativeAgentId: agentId } }
                    : { eventType: "tool.execution_partial_result", data: { toolCallId, partialOutput, durableSessionId } };
                try { opts?.onEvent?.(captured); } catch {}
            }, { sealed: this.completedShellCalls })
            : null;
        // Note: we used to emit a synthetic `assistant.streaming_progress`
        // heartbeat into CMS for the activity pane. The user found those
        // rows noisy compared to the actual reasoning snapshots, so the
        // synthetic emission was removed. The counters are still tracked
        // so we can stamp `assistant.turn_end.data.streamingChars` /
        // `streamingDeltas` for post-hoc analysis.
        const flushStreamingProgress = (_force: boolean) => {
            // Intentionally a no-op. Kept as a hook so existing call sites
            // (turn_end / session.idle / per-delta) compile without churn,
            // and so re-enabling a heartbeat is a one-line change.
        };

        function getToolEventKey(eventData: any): string | null {
            if (!eventData || typeof eventData !== "object") return null;
            if (typeof eventData.toolCallId === "string" && eventData.toolCallId.trim()) {
                return `tool:${eventData.toolCallId}`;
            }
            if (typeof eventData.requestId === "string" && eventData.requestId.trim()) {
                return `request:${eventData.requestId}`;
            }
            return null;
        }

        function extractReasoningText(payload: any): string {
            if (typeof payload === "string") return payload;
            if (!payload || typeof payload !== "object") return "";
            return String(
                payload.deltaContent
                ?? payload.content
                ?? payload.text
                ?? payload.message
                ?? payload.delta
                ?? payload.reasoning
                ?? "",
            );
        }

        function mergeReasoningText(existing: string, incoming: string): string {
            const next = String(incoming || "");
            if (!next) return existing;
            if (!existing) return next;
            if (next.startsWith(existing)) return next;
            if (existing.endsWith(next)) return existing;
            return `${existing}${next}`;
        }

        function publishReasoningSnapshot(eventType: string, force = false) {
            const content = currentReasoning.trim();
            if (!content || content === lastPublishedReasoning) return;

            const now = Date.now();
            const lengthDelta = Math.abs(content.length - lastPublishedReasoning.length);
            // Streaming makes reasoning_delta arrive constantly. Be aggressive
            // about throttling synthetic snapshots: only emit on force (turn
            // boundary), or when the content has grown by >=200 chars and
            // 5s have elapsed since the last publish.
            if (!force && (lengthDelta < 200 || now - lastReasoningPublishAt < 5000)) return;

            const captured: CapturedEvent = {
                eventType: "assistant.reasoning",
                data: {
                    content,
                    synthetic: true,
                    sourceEventType: eventType,
                },
            };
            collectedEvents.push(captured);
            lastPublishedReasoning = content;
            lastReasoningPublishAt = now;
            // Only forward to CMS on force (turn boundaries). Mid-stream
            // synthetic snapshots stay in-memory for the runTurn() return
            // value; they are noise in the activity pane.
            if (force && opts?.onEvent) {
                try { opts.onEvent(captured); } catch {}
            }
        }

        // Fed by the catch-all handler below; read by the inactivity watchdog.
        // A live turn emits a steady event stream (streaming deltas, tool
        // executions, usage updates); a dead subprocess emits nothing.
        let lastEventAt = Date.now();
        let sawAssistantIdleInRun = false, pendingWaitStaleAfterIdle = false, assistantIdleGeneration = 0, runEndedOrGuarded = false;
        // A session.idle that did not settle the run: a sent message was not confirmed yet. The run goes on with the next step.
        let idleUnsettled = false;
        let reopenGatesAfterIdle = () => {};
        const remindedTaskIds = new Set<string>(), reminderState = new SteerTurnState();
        let backgroundReminderTimer: ReturnType<typeof setTimeout> | null = null;
        const clearBackgroundReminderTimer = () => { if (backgroundReminderTimer) { clearTimeout(backgroundReminderTimer); backgroundReminderTimer = null; } };
        const closeReminderForGuardOrEnd = () => { runEndedOrGuarded = true; sawAssistantIdleInRun = false; assistantIdleGeneration += 1; clearBackgroundReminderTimer(); reminderState.gate = "closed"; };
        let armBackgroundReminderTimer = () => {};
        // Turn control: ignore a stale session.idle of an early-settled
        // previous run until this run's own work is seen.
        let swallowStaleIdle = this.staleIdlePending;
        this.staleIdlePending = false;
        const isStaleIdle = (eventType: string, event: any): boolean => {
            if (!swallowStaleIdle || isNativeChildEvent(event)) return false;
            if (eventType === "user.message" || eventType === "assistant.turn_start") {
                swallowStaleIdle = false;
                return false;
            }
            return eventType === "session.idle";
        };

        // The model run the handlers below settle: the first run, then each
        // corrective run in this turn (nextRun). Every run settles the same
        // way, on session.idle (or an aborted assistant.idle after our Stop).
        let settleRun: () => void = () => {};
        let failRun: (err: unknown) => void = () => {};
        const nextRun = (): Promise<void> => new Promise<void>((resolve, reject) => {
            settleRun = resolve;
            failRun = reject;
        });
        const turnComplete = new Promise<void>((resolve, reject) => {
            settleRun = resolve;
            failRun = reject;
            // Hang-escalation hook: forceSettleTurn() resolves the current run
            // when the SDK never fires session.idle (see stop-turn plan, edge E3).
            this.settleTurnResolver = () => settleRun();
            this.settleTurnRejecter = (err) => failRun(err);
            // Copilot SDK 2.x drops data.parentToolCallId from child tool/message/usage
            // events and carries sub-agent attribution on envelope event.agentId. Map
            // agentId -> toolCallId from subagent.started so UI/smoke projections keep
            // exact parent toolCallId correlation.
            const nativeSubagentToolCalls = new Map<string, string>();
            // Catch-all event handler — captures every event and fires onEvent immediately.
            unsubscribers.push(
                (this.copilotSession as any).on((event: any) => {
                    lastEventAt = Date.now();
                    const eventType = event.type ?? event.eventType ?? "unknown";
                    // A call's waiting shell output is recorded before its completion,
                    // and any background output emitted after completion is ignored (#471).
                    const shellData = shellOutput && event.data && typeof event.data === "object" ? event.data : null;
                    const shellToolCallId = shellData && typeof shellData.toolCallId === "string" ? shellData.toolCallId : null;
                    const shellAgentId = shellToolCallId && isNativeChildEvent(event)
                        ? String(event.agentId ?? shellData?.nativeAgentId ?? shellData?.parentToolCallId)
                        : undefined;
                    if (shellOutput && shellToolCallId) {
                        if (eventType === "tool.execution_start") {
                            shellOutput.start(shellToolCallId, shellAgentId);
                        } else if (eventType === "tool.execution_complete") {
                            shellOutput.complete(shellToolCallId, shellAgentId);
                        }
                    }
                    if (isStaleIdle(eventType, event)) return;
                    const rawEventData = event.data ?? event;
                    if (
                        eventType === "subagent.started"
                        && typeof event.agentId === "string" && event.agentId
                        && typeof rawEventData?.toolCallId === "string" && rawEventData.toolCallId
                    ) {
                        nativeSubagentToolCalls.set(event.agentId, rawEventData.toolCallId);
                    }
                    let eventData = rawEventData;
                    // Session turn control: a top-level idle closes the send gate
                    // before anything observes the event (no observer may send
                    // after it: spike cell C4c).
                    if (eventType === "session.idle" && !isNativeChildEvent(event)) {
                        if (this.steer) this.steer.gate = "closed";
                        reminderState.gate = "closed";
                    }
                    if (eventType === "user.message" && !isNativeChildEvent(event)) turnState.modelRun = randomUUID();
                    // Session turn control: a user.message confirms a steer by its messageId.
                    if (eventType === "user.message" && !isNativeChildEvent(event)) {
                        const messageId = (rawEventData as any)?.messageId;
                        if (typeof messageId === "string") { this.steer?.onUserMessage(messageId); reminderState.onUserMessage(messageId); }
                    }

                    if (typeof rawEventData === "object" && rawEventData !== null) {
                        eventData = { ...rawEventData };

                        // Streaming pieces take no part in the copy rule below.
                        // A piece is a fragment of the call: copying the call's
                        // full arguments into each of thousands of late pieces
                        // made turn results of hundreds of MB (issue #121).
                        const toolEventKey = STREAMING_EVENT_TYPES.has(eventType) ? null : getToolEventKey(eventData);
                        const toolName = typeof eventData.toolName === "string" && eventData.toolName.trim()
                            ? eventData.toolName
                            : typeof eventData.name === "string" && eventData.name.trim()
                                ? eventData.name
                                : undefined;
                        const toolArguments = eventData.arguments ?? eventData.args;

                        if (toolEventKey && (toolName || toolArguments !== undefined)) {
                            const previous = toolEventMetadataByKey.get(toolEventKey) || {};
                            toolEventMetadataByKey.set(toolEventKey, {
                                toolName: toolName ?? previous.toolName,
                                arguments: toolArguments !== undefined ? toolArguments : previous.arguments,
                            });
                        }

                        if (toolEventKey) {
                            const metadata = toolEventMetadataByKey.get(toolEventKey);
                            if (metadata?.toolName && !eventData.toolName && !eventData.name) {
                                eventData.toolName = metadata.toolName;
                            }
                            if (metadata?.arguments !== undefined && eventData.arguments == null && eventData.args == null) {
                                eventData.arguments = metadata.arguments;
                            }
                        }

                        if (
                            eventType === "tool.execution_start"
                            || eventType === "tool.execution_complete"
                            || eventType === "tool.execution_partial_result"
                            || eventType === "tool.shell_output"
                            || eventType.startsWith("external_tool.")
                        ) {
                            eventData.durableSessionId = durableSessionId;
                        }
                        if (
                            (this.config as any).activeCopilotSdkVersion === "v2"
                            && isNativeChildEvent(event)
                            && eventData.parentToolCallId == null
                            && typeof event.agentId === "string"
                        ) {
                            const mappedCallId = nativeSubagentToolCalls.get(event.agentId);
                            if (mappedCallId) eventData.parentToolCallId = mappedCallId;
                        }
                        // SDK 2 reports a BYOK model by its runtime id. Every model
                        // field that names this session's runtime id (usage,
                        // sub-agent and native-task events alike) gets the catalog
                        // name, so metrics and task rows read as on SDK 1. SDK 1
                        // reports the catalog name itself; nothing changes there.
                        if (
                            this.config.activeCopilotSdkVersion === "v2"
                            && this.config.canonicalSdkModel
                            && this.config.sdkModelName
                            && this.config.canonicalSdkModel !== this.config.sdkModelName
                        ) {
                            for (const field of Object.keys(eventData)) {
                                if ((field === "model" || field.endsWith("Model")) && eventData[field] === this.config.canonicalSdkModel) {
                                    eventData[field] = this.config.sdkModelName;
                                }
                            }
                        }
                    }

                    nativeTasks?.observe({ ...event, data: eventData });
                    // This empty ephemeral event only invalidates the CLI task
                    // registry. It is neither activity nor durable history.
                    if (eventType === "session.background_tasks_changed") return;
                    if (isNativeChildEvent(event)) {
                        // Child events share the parent subscription. Keep usage
                        // in the existing accounting stream, but namespace child
                        // transcript/tools so they cannot settle parent state or
                        // satisfy a required parent tool invocation.
                        if (/delta|streaming/.test(eventType)) return;
                        const nativeEvent: CapturedEvent = {
                            eventType: eventType === "assistant.usage" || eventType.startsWith("subagent.")
                                ? eventType : `native.${eventType}`,
                            data: { ...eventData, nativeAgentId: event.agentId ?? eventData.nativeAgentId ?? eventData.parentToolCallId },
                        };
                        // Same rule as below: a child's shell output reaches
                        // live consumers only (#471).
                        if (!TURN_RESULT_EXCLUDED_EVENT_TYPES.has(nativeEvent.eventType)) collectedEvents.push(nativeEvent);
                        try { opts?.onEvent?.(nativeEvent); } catch {}
                        if (shellOutput && eventType === "tool.shell_output" && shellToolCallId && typeof shellData?.text === "string") {
                            shellOutput.push(shellToolCallId, shellData.text, shellAgentId);
                        }
                        return;
                    }
                    if (eventType === "tool.execution_start" || eventType === "assistant.tool_call_delta") {
                        trackLateToolCallPiece(eventType, rawEventData);
                    }
                    if (eventType === "tool.execution_start" || eventType === "tool.execution_complete") this.noteNativeTaskCall(eventType, eventData);
                    if (eventType === "assistant.turn_start") {
                        reopenGatesAfterIdle();
                        clearBackgroundReminderTimer();
                        assistantIdleGeneration += 1;
                        sawAssistantIdleInRun = false;
                        if (pendingWaitStaleAfterIdle) {
                            pendingWaitStaleAfterIdle = false;
                            const dropped = turnState.pendingActions.filter((a) => DROPPABLE_STALE_WAIT_ACTIONS.has(a.type));
                            if (dropped.length > 0) {
                                turnState.pendingActions = turnState.pendingActions.filter((a) => !DROPPABLE_STALE_WAIT_ACTIONS.has(a.type));
                                opts?.trace?.(`[runTurn] session=${this.sessionId} dropped stale stored wait action(s) (${dropped.map((a) => a.type).join(", ")}) after assistant.idle`);
                            }
                        }
                        stepProducedOutput = false;
                        lastStepFailedEmpty = false;
                        stepUsage = null;
                        awaitingUsageForContent = false;
                    } else if (eventType === "tool.execution_start") {
                        stepProducedOutput = true;
                        lastStepFailedEmpty = false;
                        stepUsage = null;
                        awaitingUsageForContent = false;
                    } else if (eventType === "assistant.message") {
                        if (hasAssistantStepOutput(eventData)) {
                            stepProducedOutput = true;
                            lastStepFailedEmpty = false;
                        }
                    } else if (eventType === "assistant.usage") {
                        const finishReason = (eventData && typeof eventData === "object") ? (eventData as any).finishReason : undefined;
                        const usageMeta: UsageMeta = {
                            ...(typeof (eventData as any)?.model === "string" ? { model: (eventData as any).model } : {}),
                            ...(typeof (eventData as any)?.outputTokens === "number" ? { outputTokens: (eventData as any).outputTokens } : {}),
                            ...(typeof finishReason === "string" ? { finishReason } : {}),
                        };
                        stepUsage = usageMeta;
                        if (awaitingUsageForContent) { finalContentMeta = usageMeta; awaitingUsageForContent = false; }
                        if (finishReason === "error") { if (!stepProducedOutput) lastStepFailedEmpty = true; }
                        else { lastStepFailedEmpty = false; }
                    }
                    const captured: CapturedEvent = { eventType, data: eventData };
                    if (eventType === "session.error" && opts?.quietEmptyAnswer === true && quietedEmptyAnswer === null
                        && isEmptyAnswerQueryError(eventData)) {
                        quietedEmptyAnswer = captured;
                        return;
                    }
                    if (eventType === "session.error" && isBenignPostCompletionQueryError(eventData)) {
                        deferredSessionError = captured;
                        return;
                    }
                    if (isEmptyAssistantTranscriptEvent(eventType, eventData)) {
                        return;
                    }

                    if (eventType === "assistant.message") {
                        const content = extractAssistantMessageContent({ data: eventData });
                        if (typeof content === "string" && content.length > 0) sawAnswerText = true;
                        const textToolCall = detectTextEmittedToolCall(content);
                        if (textToolCall) {
                            textEmittedToolCallRef.current = textToolCall;
                            return;
                        }
                        // A required-tool answer is provisional until the
                        // corresponding execution event has happened. Keep an
                        // unsupported answer in the live Copilot conversation
                        // so the correction has context, but do not expose it
                        // through onEvent or the durable CMS transcript.
                        if (opts?.requiredTool && !requiredToolDone(turnState, collectedEvents, opts.requiredTool)) {
                            return;
                        }
                        if (content !== undefined) {
                            finalContent = content;
                            finalContentMeta = stepUsage ? { ...stepUsage } : null;
                            awaitingUsageForContent = stepUsage === null;
                        }
                        liveTurn?.finalMessage(eventData);
                        publishReasoningSnapshot("assistant.message", true);
                    }

                    // Track turn boundaries so we can stamp turn_end with a
                    // durationMs and the streaming counters.
                    if (eventType === "assistant.turn_start") {
                        liveTurn?.startTurn();
                        turnStartedAtMs = Date.now();
                        streamingDeltaCount = 0;
                        streamingDeltaChars = 0;
                    } else if (eventType === "assistant.turn_end") {
                        flushStreamingProgress(true);
                        liveTurn?.finishTurn();
                        if (turnStartedAtMs && eventData && typeof eventData === "object") {
                            (eventData as Record<string, unknown>).durationMs = Date.now() - turnStartedAtMs;
                            (eventData as Record<string, unknown>).streamingDeltas = streamingDeltaCount;
                            (eventData as Record<string, unknown>).streamingChars = streamingDeltaChars;
                        }
                        turnStartedAtMs = null;
                    } else if (eventType === "assistant.streaming_delta") {
                        // Copilot progress is { totalResponseSizeBytes }, NOT
                        // text. Feeding it to messageDelta selects a fallback
                        // message ID and resets the answer between real chunks.
                        // Keep the raw observer contract, but do not accumulate,
                        // count or persist these progress-only notifications.
                        if (opts?.onEvent) {
                            try { opts.onEvent(captured); } catch {}
                        }
                        return;
                    } else if (eventType === "assistant.message_delta") {
                        // A model that skipped the required tool may stream a
                        // complete-looking answer before we can issue the
                        // correction. Treat those deltas like its provisional
                        // assistant.message: do not expose them to live event
                        // consumers. Once the tool starts, the grounded answer
                        // streams normally.
                        if (opts?.requiredTool && !requiredToolDone(turnState, collectedEvents, opts.requiredTool)) {
                            return;
                        }
                        streamingDeltaCount += 1;
                        const deltaText = (eventData && typeof eventData === "object")
                            ? ((eventData as any).deltaContent ?? (eventData as any).delta ?? (eventData as any).content ?? "")
                            : "";
                        if (typeof deltaText === "string") streamingDeltaChars += deltaText.length;
                        if (typeof deltaText === "string" && deltaText.length > 0) sawAnswerText = true;
                        liveTurn?.messageDelta(eventData);
                        // Don't record the delta itself in collectedEvents —
                        // it's pure noise for replay. Only emit the throttled
                        // synthetic when we actually received text; some
                        // deltas carry no content and would render as
                        // "[streaming] 4s · 0 chars".
                        if (streamingDeltaChars > 0) flushStreamingProgress(false);
                        if (opts?.onEvent) {
                            // Forward the raw delta too in case onDelta-style
                            // consumers want it; they're already filtered out
                            // of CMS persistence by EPHEMERAL_TYPES.
                            try { opts.onEvent(captured); } catch {}
                        }
                        return;
                    }

                    // Dedup real `assistant.reasoning` events from the SDK.
                    // With streaming enabled the SDK can re-emit the same
                    // reasoning snapshot multiple times in a burst, which
                    // would otherwise flood CMS and the activity pane with
                    // visually-identical lines. Drop the event if its content
                    // matches the last reasoning snapshot we already
                    // persisted.
                    if (eventType === "assistant.reasoning") {
                        const content = String(extractReasoningText(eventData) || "").trim();
                        liveTurn?.finalReasoning(eventData);
                        if (content && content === lastPublishedReasoning) {
                            return;
                        }
                        if (content) {
                            lastPublishedReasoning = content;
                            lastReasoningPublishAt = Date.now();
                        }
                    }

                    if (eventType === "assistant.reasoning_delta" || eventType === "reasoning_delta") {
                        liveTurn?.reasoningDelta(eventData);
                    }

                    // Streaming fragments (assistant.tool_call_delta,
                    // assistant.reasoning_delta, ...) and the conversation
                    // snapshot go to live consumers only: nothing in the turn
                    // reads them back, and one large tool call can stream
                    // thousands of fragments (see turn-result-events.ts).
                    if (!TURN_RESULT_EXCLUDED_EVENT_TYPES.has(eventType)) collectedEvents.push(captured);
                    // Fire immediately so callers can write to CMS in real-time
                    if (opts?.onEvent) {
                        try { opts.onEvent(captured); } catch {}
                    }
                    if (shellOutput && eventType === "tool.shell_output" && shellToolCallId && typeof shellData?.text === "string") {
                        shellOutput.push(shellToolCallId, shellData.text);
                    }
                }),
            );

            unsubscribers.push(
                (this.copilotSession as any).on("assistant.reasoning", (event: any) => {
                    if (isNativeChildEvent(event)) return;
                    currentReasoning = String(extractReasoningText(event?.data ?? event) || "").trim();
                    if (currentReasoning) {
                        lastPublishedReasoning = currentReasoning;
                        lastReasoningPublishAt = Date.now();
                    }
                }),
            );

            for (const eventType of ["assistant.reasoning_delta", "reasoning_delta"] as const) {
                unsubscribers.push(
                    (this.copilotSession as any).on(eventType, (event: any) => {
                        if (isNativeChildEvent(event)) return;
                        currentReasoning = mergeReasoningText(
                            currentReasoning,
                            extractReasoningText(event?.data ?? event),
                        );
                        publishReasoningSnapshot(eventType);
                    }),
                );
            }

            // Stream deltas to the caller if requested
            if (opts?.onDelta) {
                unsubscribers.push(
                    (this.copilotSession as any).on("assistant.message_delta", (event: any) => {
                        if (isNativeChildEvent(event)) return;
                        if (opts.requiredTool && !requiredToolDone(turnState, collectedEvents, opts.requiredTool)) return;
                        if (event.data?.deltaContent) {
                            opts.onDelta!(event.data.deltaContent);
                        }
                    }),
                );
            }

            // Notify caller of tool execution starts
            if (opts?.onToolStart) {
                unsubscribers.push(
                    (this.copilotSession as any).on("tool.execution_start", (event: any) => {
                        if (isNativeChildEvent(event)) return;
                        opts.onToolStart!(event.data?.toolName ?? "unknown", event.data?.toolArgs);
                    }),
                );
            }

            // Turn control (V4 Stop): after an abort, CLI 1.0.83 sends no
            // session.idle while the turn waits on a shell it moved to the
            // background (a steer did that); it sends assistant.idle
            // { aborted: true }. After our own Stop that ends the run.
            // Ordinary turns, steers and timeouts still settle on session.idle.
            unsubscribers.push(
                (this.copilotSession as any).on("assistant.idle", (event: any) => {
                    if (isNativeChildEvent(event)) return;
                    const steer = this.steer;
                    if (!steer || !this.stopRequest || event.data?.aborted !== true) {
                        if (!turnSettled && !runEndedOrGuarded && !this.stopRequest && event?.data?.aborted !== true) {
                            sawAssistantIdleInRun = true;
                            pendingWaitStaleAfterIdle = true;
                            armBackgroundReminderTimer();
                        }
                        return;
                    }
                    closeReminderForGuardOrEnd();
                    pendingWaitStaleAfterIdle = false;
                    steer.gate = "closed";
                    flushStreamingProgress(true);
                    publishReasoningSnapshot("session.idle", true);
                    liveTurn?.finishTurn();
                    steer.onIdle();
                    reminderState.onIdle();
                    this.staleIdlePending = true;
                    settleRun();
                }),
            );

            // session.idle = turn finished (normal completion or post-abort)
            unsubscribers.push(
                (this.copilotSession as any).on("session.idle", (event: any) => {
                    if (isNativeChildEvent(event)) return;
                    if (swallowStaleIdle) return;
                    sawAssistantIdleInRun = false;
                    assistantIdleGeneration += 1;
                    clearBackgroundReminderTimer();
                    const steer = this.steer;
                    if (steer) steer.gate = "closed";
                    reminderState.gate = "closed";
                    flushStreamingProgress(true);
                    publishReasoningSnapshot("session.idle", true);
                    liveTurn?.finishTurn();
                    // Turn control: close the send gate before anything else. A
                    // steer sent but not yet confirmed keeps the turn open until
                    // its user.message and the following idle; a send after
                    // idle would start a new CLI run (spike cells C4a-C4c). The
                    // turn timeout still bounds the wait. A stopped turn settles
                    // at once: its steers are not delivered anyway.
                    steer?.onIdle();
                    reminderState.onIdle();
                    if (this.stopRequest) { pendingWaitStaleAfterIdle = false; settleRun(); return; }
                    idleUnsettled = true;
                    const settleWhenReady = () => { if ((steer && !steer.isSettled()) || !reminderState.isSettled()) return; idleUnsettled = false; pendingWaitStaleAfterIdle = false; settleRun(); };
                    if (steer) steer.settle = settleWhenReady;
                    reminderState.settle = settleWhenReady;
                    steer?.trySettle();
                    reminderState.trySettle();
                }),
            );
        });

        // Wall-clock turn cap — the blunt backstop. On by default (see
        // DEFAULT_TURN_TIMEOUT_MS); an explicit turnTimeoutMs of 0 disables it.
        // It counts from the start of the turn, so the wait for a command of an earlier attempt is part of it.
        const timeLeft = this.turnTimeLeft();
        let turnTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = timeLeft < Infinity
            ? new Promise<void>((_, reject) => {
                turnTimeoutTimer = setTimeout(() => {
                    // The guard aborts the run next: no steer may be sent from here on (spike cell C5b).
                    this.closeSteerGate();
                    closeReminderForGuardOrEnd();
                    reject(new Error("Turn timed out"));
                }, Math.max(0, timeLeft));
                (turnTimeoutTimer as any).unref?.();
            })
            : null;

        // Inactivity watchdog — the sharp detector for a dead CLI subprocess.
        // Re-arms from lastEventAt so any event resets it; fires only on total
        // silence. The threshold must exceed the longest legitimate quiet gap
        // (a non-streaming external tool call), hence minutes, not seconds.
        // Issue 478: silence alone is not death. A quiet attached background
        // shell emits no SDK events while the CLI stays healthy, so at the
        // threshold the watchdog probes the CLI before declaring the turn
        // lost: a responsive RPC naming at least one live task re-arms it; a
        // hung RPC, an exited runtime or no live task fires as before. A
        // sandbox call of this turn that still runs is live work too: it runs
        // outside the CLI, which lists no task for it and sends no events.
        // The wall-clock cap above stays the outer bound on the whole turn.
        const INACTIVITY_TIMEOUT = this.config.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS;
        let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
        // Set in the finally block: a probe that settles after the turn must not re-arm a timer.
        let turnSettled = false;
        const inactivityPromise = INACTIVITY_TIMEOUT > 0
            ? new Promise<void>((_, reject) => {
                const arm = (delayMs: number) => {
                    inactivityTimer = setTimeout(() => {
                        const idleMs = Date.now() - lastEventAt;
                        if (idleMs < INACTIVITY_TIMEOUT) {
                            arm(INACTIVITY_TIMEOUT - idleMs);
                            return;
                        }
                        // Asked before and after the CLI: a sandbox call that ends in between is no longer counted, and the
                        // event of its result may still be on its way.
                        const sandboxCallRan = this.sandboxCallRuns();
                        void this.probeTurnHoldingTasks(WATCHDOG_PROBE_TIMEOUT_MS).then((liveTasks) => {
                            if (turnSettled || runEndedOrGuarded) return;
                            if (liveTasks && (liveTasks.length > 0 || sandboxCallRan || this.sandboxCallRuns())) {
                                opts?.trace?.(liveTasks.length > 0
                                    ? `[runTurn] session=${this.sessionId} inactivity check found ${liveTasks.length} live task(s) holding turn open: ${formatTurnHoldingTasks(liveTasks, this.processHost?.now() ?? Date.now())}`
                                    : `[runTurn] session=${this.sessionId} inactivity check found a running sandbox call`);
                                lastEventAt = Date.now();
                                arm(INACTIVITY_TIMEOUT);
                                return;
                            }
                            const quietMs = Date.now() - lastEventAt;
                            if (quietMs < INACTIVITY_TIMEOUT) { arm(INACTIVITY_TIMEOUT - quietMs); return; }
                            this.closeSteerGate();
                            closeReminderForGuardOrEnd();
                            reject(new Error(
                                `No events from the Copilot CLI subprocess for ${Math.round(quietMs / 1000)}s — `
                                + `${TURN_INACTIVITY_ERROR_MARKER}; treating the turn as lost.`,
                            ));
                        });
                    }, delayMs);
                    (inactivityTimer as any).unref?.();
                };
                arm(INACTIVITY_TIMEOUT);
            })
            : null;

        const canSendReminderFor = (gen: number) => !turnSettled && !runEndedOrGuarded && !guardExpired && sawAssistantIdleInRun
            && assistantIdleGeneration === gen && !this.stopRequest && this.runInterrupt?.reason == null
            && opts?.mayStillSend?.() !== false && !reminderState.ended && reminderState.gate === "open"
            && (!this.steer || this.steer.gate === "open");
        // The step proves that the CLI works again, so a send joins this run. Controls held since the idle are applied now.
        reopenGatesAfterIdle = () => {
            if (!idleUnsettled) return;
            idleUnsettled = false;
            if (turnSettled || runEndedOrGuarded || guardExpired || this.stopRequest || this.runInterrupt?.reason != null
                || opts?.mayStillSend?.() === false || opts?.turnControl?.heldFailure?.() != null) return;
            reminderState.gate = "open";
            if (this.steer) { this.steer.gate = "open"; opts?.turnControl?.gateOpened(); }
        };
        armBackgroundReminderTimer = () => {
            clearBackgroundReminderTimer();
            const gen = ++assistantIdleGeneration;
            if (turnSettled || runEndedOrGuarded) return;
            backgroundReminderTimer = setTimeout(() => {
                backgroundReminderTimer = null;
                if (!canSendReminderFor(gen)) return;
                void this.probeTurnHoldingTasks(WATCHDOG_PROBE_TIMEOUT_MS).then(async (liveTasks) => {
                    if (!canSendReminderFor(gen)) return;
                    const unreminded = (liveTasks ?? []).filter((t) => !remindedTaskIds.has(t.id));
                    if (unreminded.length === 0) return;
                    for (const t of unreminded) remindedTaskIds.add(t.id);
                    const nowMs = this.processHost?.now() ?? Date.now();
                    opts?.trace?.(`[runTurn] session=${this.sessionId} reminding agent after ${Math.round(DEFAULT_BACKGROUND_TASK_REMINDER_MS / 1000)}s about ${unreminded.length} background task(s): ${formatTurnHoldingTasks(unreminded, nowMs)}`);
                    reminderState.inFlight += 1;
                    let messageId: unknown, sentOk = false;
                    try {
                        messageId = await (this.copilotSession as any).send({ prompt: buildBackgroundReminderText(unreminded, nowMs), mode: "immediate" });
                        sentOk = true;
                    } catch (err: any) {
                        opts?.trace?.(`[runTurn] session=${this.sessionId} background task reminder send failed: ${err?.message ?? err}`);
                    } finally { reminderState.inFlight -= 1; }
                    if (reminderState.ended) return;
                    if (sentOk && typeof messageId === "string" && messageId) reminderState.recordSent(messageId);
                    else reminderState.trySettle();
                });
            }, DEFAULT_BACKGROUND_TASK_REMINDER_MS);
            (backgroundReminderTimer as any).unref?.();
        };

        // Both guards also race the correction-loop idle waits below. Mark
        // their rejections as handled so the loser of a race never surfaces
        // as an unhandled rejection before the finally-block clears its timer.
        // Issue 329: the runtime guard rejects as soon as the session's
        // runtime process exits. The SDK leaves requests on a closed
        // connection pending, so without it the turn would wait for the
        // inactivity watchdog.
        const runtimeWatch = this.runtimeWatch;
        const runtimePromise = runtimeWatch
            ? new Promise<void>((_, reject) => {
                unsubscribers.push(runtimeWatch.onExit((exit) => {
                    this.closeSteerGate();
                    closeReminderForGuardOrEnd();
                    reject(new Error(copilotRuntimeExitMessage(exit)));
                }));
            })
            : null;
        const guards: Promise<void>[] = [timeoutPromise, inactivityPromise, runtimePromise]
            .filter((p): p is Promise<void> => p !== null);
        // Q2 (review D2): whether a guard expired, for the step reminder's checks after the run settled.
        let guardExpired = false as boolean;
        for (const guard of guards) guard.catch(() => { guardExpired = true; });
        let v2AgentStopChecked = false;
        // Work that is pending in the turn now (a Stop, an interrupt, a steer in flight, unconfirmed or held): checked
        // before the gate is asked and again when it answers (review E1), so a steer accepted meanwhile goes first.
        const turnWorkPending = (): boolean => Boolean(this.stopRequest)
            || opts?.mayStillSend?.() === false
            || this.runInterrupt?.reason != null
            || (opts?.turnControl?.heldStop() ?? null) !== null
            || opts?.turnControl?.hasHeldControls?.() === true
            || (this.steer !== null && (this.steer.inFlight > 0 || this.steer.unconfirmed.size > 0));
        this.activeTurnWorkflowStopGate = async (): Promise<string | null> => {
            const stepReminder = opts?.stepReminder;
            if (!stepReminder) return null;
            if (this.config.workflowAgentChild !== true) return null;
            if (this.workflowVisitIsDecided()) return null;
            if (v2AgentStopChecked) return null;
            if (turnState.pendingActions.length > 0) return null;
            if (textEmittedToolCallRef.current) return null;
            if (opts?.requiredTool && !requiredToolDone(turnState, collectedEvents, opts.requiredTool)) return null;
            const scheduleEffect = turnScheduleEffect(turnState.queuedActions);
            if (scheduleEffect === "set") return null;
            if (deferredSessionError !== null || quietedEmptyAnswer !== null || lastStepFailedEmpty) return null;
            if (collectedEvents.some(event => event.eventType === "session.error")) return null;
            if (hasInvokedTool(collectedEvents, COMPLETE_WORKFLOW_NODE_TOOL)) return null;
            if (turnAskedForAnswer(collectedEvents)) return null;
            if (answerAsksParent(finalContent)) return null;
            if (guardExpired || turnWorkPending()) return null;
            const reminder = await this.awaitStepReminderGate(
                stepReminder,
                { scheduleCancelled: scheduleEffect === "cancel" },
                guards,
                opts?.trace,
            );
            v2AgentStopChecked = true;
            if (!reminder || guardExpired || turnWorkPending()) return null;
            const diagnostic: CapturedEvent = {
                eventType: "runtime.workflow_step_reminded",
                data: { stateId: reminder.stateId, n: reminder.n, max: reminder.max, sessionId: this.sessionId },
            };
            collectedEvents.push(diagnostic);
            finalContent = undefined;
            if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
            return workflowAgentReminderText(reminder.stateId, reminder.cycle, reminder.requiredTools, reminder.missingTools);
        };

        // Review RT-D3 (C5): the error of a control admission that failed (kept by the turn's binding); thrown so the turn
        // fails as a failed send does, before any prompt is sent.
        const throwHeldFailure = (): void => {
            const failure = opts?.turnControl?.heldFailure?.() ?? null;
            if (failure) throw failure;
        };

        // A corrective model run inside this turn (the tool-call-as-text and
        // required-tool guards). It runs like the first run: turn control holds
        // controls until the corrective prompt is sent, then applies steers and
        // Stop live, and the run settles through the same handlers. A Stop,
        // applied or still held, means no corrective prompt is sent. Returns
        // false when the turn stops instead. `hooks.beforeSend` runs once the corrective prompt is certain to be sent,
        // just before it is: local bookkeeping only, never an observer (nothing may run between the last check and the
        // send; review E2). `hooks.afterSend` runs once the SDK accepted the prompt, before the send gate opens: a Stop
        // its observer asks for keeps the gate closed.
        // Review RT-F1: a model run was sent and has not settled (set at each send, cleared when its run ends normally).
        const canSendCorrection = (): boolean => {
            const heldStop = this.steer ? opts?.turnControl?.heldStop() ?? null : null;
            if (heldStop !== null && !this.stopRequest) this.stopRequest = { reason: heldStop, requestedAt: Date.now() };
            if (this.stopRequest) return false;
            // Review RT-D3 (C5): a control admission that failed fails the turn; no corrective or reminder prompt is sent.
            throwHeldFailure();
            // Workflow intake (runTurnV5; review of c1bda7a2, W3): a run that was aborted (the activity's cancellation), or
            // whose activity may no longer send, sends no corrective prompt either. A run neither aborted nor cancelled
            // still corrects. Every other turn is unchanged.
            const intake = opts?.intakeAdmission;
            if (intake && (this.runInterrupt?.reason != null || intake.eligible?.() === false)) return false;
            // Review SF-3 (#382): a cancelled activity (a lost lock or a terminal cancel) sends no corrective or reminder prompt.
            if (opts?.mayStillSend?.() === false) return false;
            return true;
        };

        let runLive = false;
        // Where the events of the last corrective run begin, and the held-back query error from before it.
        let correctionEventsFrom = 0;
        let deferredBeforeCorrection = null as CapturedEvent | null;
        const runCorrection = async (message: Record<string, unknown>,
            hooks: { beforeSend?: () => void; afterSend?: () => void } = {}): Promise<boolean> => {
            if (!canSendCorrection()) return false;
            hooks.beforeSend?.();
            sawAssistantIdleInRun = false; pendingWaitStaleAfterIdle = false; idleUnsettled = false; assistantIdleGeneration += 1; clearBackgroundReminderTimer();
            stepProducedOutput = false;
            lastStepFailedEmpty = false;
            const done = nextRun();
            correctionEventsFrom = collectedEvents.length;
            deferredBeforeCorrection = deferredSessionError;
            if (this.steer) this.steer.gate = "pending";
            reminderState.gate = "pending";
            runLive = true;
            await this.copilotSession.send(message as any);
            hooks.afterSend?.();
            if (reminderState.gate === "pending") reminderState.gate = "open";
            if (this.steer && this.steer.gate === "pending") {
                this.steer.gate = "open";
                opts?.turnControl?.gateOpened();
            }
            if (guards.length > 0) {
                await Promise.race([done, ...guards]);
            } else {
                await done;
            }
            runLive = false;
            return true;
        };

        const hasUnrecoveredModelStepError = (): boolean => (
            lastStepFailedEmpty
            && turnState.pendingActions.length === 0
            && !this.stopRequest
            && this.runInterrupt?.reason == null
            && opts?.mayStillSend?.() !== false
            && deferredSessionError === null
            && quietedEmptyAnswer === null
            && !collectedEvents.some((e) => e.eventType === "session.error")
        );
        const failModelStepError = (): TurnResult => {
            const diagnostic: CapturedEvent = {
                eventType: "runtime.model_step_error",
                data: { final: true, sessionId: this.sessionId },
            };
            collectedEvents.push(diagnostic);
            if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
            const accepted = acceptedChanges(turnState);
            return {
                type: "error",
                message: MODEL_STEP_ERROR_MESSAGE,
                events: collectedEvents,
                ...(accepted.length > 0 ? { queuedActions: accepted } : {}),
            } as any;
        };

        const withRequiredTool = (text: string): string => (opts?.requiredTool
            ? [
                `[SYSTEM: For this request, you MUST invoke the tool "${opts.requiredTool}" before giving your answer.`,
                `Do not answer from memory, estimation, or mental math.`,
                `If the tool is available, calling it is mandatory for this turn.]`,
                "",
                text,
            ].join("\n")
            : text);
        const withRecoveredNotes = (text: string): string => [...recoveredNotes, text].join("\n\n");
        const effectivePrompt = withRequiredTool(withRecoveredNotes(prompt));

        try {
            normalizeCopilotSessionMessageHistory(this.copilotSession as any);

            // Turn control: a Stop that arrived before the prompt was sent
            // ends the turn without a model run (plan P21).
            const heldStop = opts?.turnControl?.heldStop() ?? null;
            if (this.steer && heldStop !== null) {
                this.steer.gate = "closed";
                if (!this.stopRequest) this.stopRequest = { reason: heldStop, requestedAt: Date.now() };
                return { type: "stopped", reason: heldStop };
            }
            // Review RT-D3 (C5): a control admission that failed before the run started fails the turn; no model run.
            throwHeldFailure();

            // Workflow intake (runTurnV5; exposure protocol revision 2,
            // section 4): every check that ends this run without a send is
            // behind us. The carried items are admitted first, the answer
            // awaited against the run's guards and its Stop, abort or forced
            // settle, then the run checks again, immediately before its send,
            // that it may still send. It sends the prompt with the items only
            // when admitted, the prompt without them when refused, and nothing
            // when it ends first or the admission fails.
            let initialPrompt = effectivePrompt;
            let initialDisplay: string | null = effectivePrompt !== prompt ? prompt : null;
            const intake = opts?.intakeAdmission;
            if (intake) {
                const admitted = await this.awaitIntakeAdmission(intake, guards);
                if (admitted.kind === "ended") return admitted.result;
                const stopNow = this.steer ? opts?.turnControl?.heldStop() ?? null : null;
                if (stopNow !== null && !this.stopRequest) this.stopRequest = { reason: stopNow, requestedAt: Date.now() };
                // Review of c1bda7a2, W2: the activity's own eligibility (false once it is cancelled) is read here, synchronously,
                // for an include and an omit alike.
                if (this.stopRequest || this.runInterrupt?.reason != null || this.steer?.gate === "closed" || intake.eligible?.() === false) {
                    this.closeSteerGate();
                    return this.stopRequest
                        ? { type: "stopped", reason: this.stopRequest.reason }
                        : { type: "error", message: INTAKE_ENDED_BEFORE_SEND_MESSAGE };
                }
                // RT-D3 (C5): an admission that failed while the intake was decided fails the turn before the send.
                throwHeldFailure();
                if (admitted.kind === "omit") {
                    initialPrompt = withRequiredTool(withRecoveredNotes(intake.promptWithoutIntake));
                    initialDisplay = initialPrompt !== intake.promptWithoutIntake ? intake.promptWithoutIntake : null;
                } else {
                    intake.included();
                }
            }

            // Review SF-3 (#382): the activity's cancellation, read synchronously immediately before the send: a cancelled
            // activity (a lost lock or a terminal cancel) starts no model run, and its result is not saved.
            if (opts?.mayStillSend?.() === false) {
                this.closeSteerGate();
                return { type: "cancelled" };
            }
            // The guard of the time limit is asked only after the send.
            if (this.turnTimeLeft() <= 0) throw new Error("Turn timed out");

            // Fire the prompt — non-blocking. Image attachments arrive as
            // ready-to-send base64 blobs (fetched + vision-gated by the runTurn
            // activity host); the Copilot runtime packs them into the
            // provider-specific multimodal content.
            const isV2Sdk = this.config.activeCopilotSdkVersion === "v2" || this.config.copilotSdkVersion === "v2";
            let v2MessageSource: "user" | "system" | `agent-${string}` | `automation-${string}` | undefined;
            let effectiveDisplayPrompt: string | null = initialDisplay;
            if (isV2Sdk) {
                if (opts?.messageSource) {
                    v2MessageSource = opts.messageSource;
                } else if (opts?.cycleOrigin === "cron" || opts?.cycleOrigin === "cron_at") {
                    v2MessageSource = "automation-cron";
                } else {
                    const sender = opts?.messageSender as { kind?: string; sessionId?: string; agentId?: string } | undefined;
                    if (sender?.kind === "agent") {
                        const rawId = String(sender.sessionId || sender.agentId || "peer").trim();
                        v2MessageSource = `agent-${rawId || "peer"}`;
                    } else if (sender?.kind === "system") {
                        v2MessageSource = "system";
                    }
                }
                const splitDisplay = splitSystemContextBlock(initialDisplay ?? initialPrompt);
                if (splitDisplay.note && splitDisplay.prompt.trim().length > 0) {
                    effectiveDisplayPrompt = splitDisplay.prompt;
                }
                initialV2MessageSource = v2MessageSource;
            }
            runLive = true;
            await (this.copilotSession as any).send({
                prompt: initialPrompt,
                ...(v2MessageSource ? { source: v2MessageSource } : {}),
                ...(effectiveDisplayPrompt !== null ? { displayPrompt: effectiveDisplayPrompt } : {}),
                ...(opts?.requiredTool ? { requiredTool: opts.requiredTool } : {}),
                ...(opts?.attachments && opts.attachments.length > 0
                    ? {
                        attachments: opts.attachments.map((a) => ({
                            type: "blob" as const,
                            data: a.data,
                            mimeType: a.mimeType,
                            ...(a.displayName ? { displayName: a.displayName } : {}),
                        })),
                    }
                    : {}),
            });
            this.promptSent = true;

            // Turn control: the prompt is sent, so steers may follow. Controls
            // held until now are applied in order.
            if (reminderState.gate === "pending") reminderState.gate = "open";
            if (this.steer && this.steer.gate === "pending") {
                this.steer.gate = "open";
                opts?.turnControl?.gateOpened();
            }

            // Wait for session.idle, or a guard rejection (wall-clock cap /
            // inactivity watchdog) when enabled.
            if (guards.length > 0) {
                await Promise.race([turnComplete, ...guards]);
            } else {
                await turnComplete;
            }
            runLive = false;

            // ── Guard: final model step ended with finishReason "error" and no output ──
            let modelErrorContinuations = 0;
            while (
                modelErrorContinuations < MAX_MODEL_ERROR_CONTINUATIONS
                && hasUnrecoveredModelStepError()
            ) {
                if (!canSendCorrection()) break;
                modelErrorContinuations++;
                const diagnostic: CapturedEvent = {
                    eventType: "runtime.model_step_error",
                    data: { attempt: modelErrorContinuations, sessionId: this.sessionId },
                };
                collectedEvents.push(diagnostic);
                if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                if (!(await runCorrection({ prompt: buildModelStepErrorContinuation() }))) break;
            }
            if (hasUnrecoveredModelStepError()) return failModelStepError();

            // ── Guard: tool call emitted as text instead of executed ──────────
            // If the model typed a tool call as `<invoke .../>` text rather than
            // calling it, that call did not run. Re-prompt it (bounded) to
            // actually invoke the tool so a consequential call is never silently
            // dropped. If a control tool already scheduled a turn boundary, we
            // still return an error rather than accepting a transcript that
            // implied another unexecuted tool side effect.
            // The check runs after the first run and again after the step reminder's run (Q2, review D4), with one
            // budget of corrections for the whole turn.
            let textToolCallCorrections = 0;
            const settleTextToolCalls = async (): Promise<TurnResult | null> => {
                while (
                    textToolCallCorrections < MAX_TEXT_TOOL_CALL_CORRECTIONS &&
                    !hasTerminalTurnBoundary(turnState) &&
                    textEmittedToolCallRef.current
                ) {
                    const offendingTool = textEmittedToolCallRef.current.toolName;
                    const rawContent = textEmittedToolCallRef.current.rawContent;
                    textEmittedToolCallRef.current = null;
                    textToolCallCorrections++;
                    const diagnostic: CapturedEvent = {
                        eventType: "runtime.tool_call_as_text",
                        data: { toolName: offendingTool, rawContent, attempt: textToolCallCorrections, sessionId: this.sessionId },
                    };
                    collectedEvents.push(diagnostic);
                    if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }

                    finalContent = undefined;
                    if (!(await runCorrection({ prompt: buildTextEmittedToolCallCorrection(offendingTool) }))) break;
                }

                if (textEmittedToolCallRef.current) {
                    const diagnostic: CapturedEvent = {
                        eventType: "runtime.tool_call_as_text",
                        data: { toolName: textEmittedToolCallRef.current.toolName, rawContent: textEmittedToolCallRef.current.rawContent, final: true, sessionId: this.sessionId },
                    };
                    collectedEvents.push(diagnostic);
                    if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                    const message = buildTextEmittedToolCallCorrection(textEmittedToolCallRef.current.toolName);
                    const accepted = acceptedChanges(turnState);
                    return {
                        type: "error",
                        message,
                        events: collectedEvents,
                        ...(accepted.length > 0 ? { queuedActions: accepted } : {}),
                    } as any;
                }
                return null;
            };
            const textToolCallFailure = await settleTextToolCalls();
            if (textToolCallFailure) return textToolCallFailure;

            let requiredToolCorrections = 0;
            while (
                opts?.requiredTool &&
                !hasTerminalTurnBoundary(turnState) &&
                !requiredToolDone(turnState, collectedEvents, opts.requiredTool) &&
                requiredToolCorrections < MAX_REQUIRED_TOOL_CORRECTIONS
            ) {
                requiredToolCorrections++;
                const diagnostic: CapturedEvent = {
                    eventType: "runtime.required_tool_not_invoked",
                    data: {
                        toolName: opts.requiredTool,
                        attempt: requiredToolCorrections,
                        sessionId: this.sessionId,
                    },
                };
                collectedEvents.push(diagnostic);
                if (opts.onEvent) { try { opts.onEvent(diagnostic); } catch {} }

                finalContent = undefined;
                if (!(await runCorrection({ prompt: buildRequiredToolCorrection(opts.requiredTool), requiredTool: opts.requiredTool }))) break;
            }

            if (opts?.requiredTool && !requiredToolDone(turnState, collectedEvents, opts.requiredTool)) {
                const accepted = acceptedChanges(turnState);
                const diagnostic: CapturedEvent = {
                    eventType: "runtime.required_tool_not_invoked",
                    data: { toolName: opts.requiredTool, final: true, sessionId: this.sessionId },
                };
                collectedEvents.push(diagnostic);
                if (opts.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                // A model that failed could not use the tool: its own error is the cause, and another attempt can help.
                const modelError = collectedEvents.find((event) => event.eventType === "session.error")?.data as { message?: string } | undefined;
                return {
                    type: "error",
                    ...(modelError ? { message: `Execution failed: ${modelError.message ?? "Unknown session error"}` }
                        : { message: `Required tool "${opts.requiredTool}" was not invoked after ${requiredToolCorrections + 1} attempts.`, retryable: false }),
                    events: collectedEvents,
                    ...(accepted.length > 0 ? { queuedActions: accepted } : {}),
                } as any;
            }

            // Owner decision Q2 (workflow/agent-reminder.ts): a workflow agent state's own child whose turn would end
            // with nothing pending is reminded to finish its step once, in this turn, after the corrections above. Only
            // after a natural, quiet end of the run: no control tool ended the turn, the turn queued no schedule set, did
            // not call complete_workflow_node, asked no other session (or its parent, in its answer) a question, and had
            // no error (review D3); no Stop, interrupt or expired guard, and no steer in flight, unconfirmed or held. The
            // session.idle that ended the run closed the steer gate; runCorrection opens it again for the reminder, as
            // for the other corrections (review D1). The activity's gate checks the step and records the reminder first,
            // raced with the turn's guards and its Stop (review D2). The reminder's own answer gets the same tool-call
            // check as the first run's (review D4). The turn then ends as it ends, whatever the model does.
            const scheduleEffect = turnScheduleEffect(turnState.queuedActions);
            const stepReminder = opts?.stepReminder;
            if (stepReminder
                && this.config.workflowAgentChild === true
                && !v2AgentStopChecked
                && turnState.pendingActions.length === 0
                && scheduleEffect !== "set"
                && deferredSessionError === null
                && quietedEmptyAnswer === null
                && !lastStepFailedEmpty
                && !collectedEvents.some(event => event.eventType === "session.error")
                && !hasInvokedTool(collectedEvents, COMPLETE_WORKFLOW_NODE_TOOL)
                && !turnAskedForAnswer(collectedEvents)
                && !answerAsksParent(finalContent)
                && !guardExpired
                && !turnWorkPending()) {
                const reminder = await this.awaitStepReminderGate(stepReminder, { scheduleCancelled: scheduleEffect === "cancel" }, guards, opts?.trace);
                // When the gate answers: a guard that expired meanwhile ends the turn by its own handling; work that became
                // pending meanwhile (a Stop, an interrupt, a steer) is left to the turn's normal end, and nothing is sent.
                if (reminder && guardExpired) await Promise.race(guards);
                if (reminder && turnWorkPending()) {
                    opts?.trace?.(`[runTurn] session=${this.sessionId} no step reminder: the turn has pending work now`);
                } else if (reminder) {
                    // The runtime event says the reminder was sent: it is published only once the SDK accepted the prompt.
                    const diagnostic: CapturedEvent = {
                        eventType: "runtime.workflow_step_reminded",
                        data: { stateId: reminder.stateId, n: reminder.n, max: reminder.max, sessionId: this.sessionId },
                    };
                    const sent = await runCorrection({ prompt: workflowAgentReminderText(reminder.stateId, reminder.cycle,
                        reminder.requiredTools, reminder.missingTools) }, {
                        beforeSend: () => {
                            collectedEvents.push(diagnostic);
                            finalContent = undefined;
                        },
                        afterSend: () => {
                            if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                        },
                    });
                    if (sent) {
                        const reminderFailure = await settleTextToolCalls();
                        if (reminderFailure) return reminderFailure;
                    }
                }
            }

            // ── Guard: oversized reply or output-token-limit cutoff (issue #629) ──
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunOk, RunErr, RunStop, RunDead
            const emitOversized = (ev: ReturnType<typeof buildOversizedReplyEvent>) => {
                collectedEvents.push(ev);
                if (opts?.onEvent) { try { opts.onEvent(ev); } catch {} }
            };
            const inspectContent = () => {
                if (typeof finalContent !== "string" || !finalContent.length) return null;
                const rawBytes = utf8Bytes(finalContent), serializedBytes = jsonBytes(finalContent), meta = finalContentMeta;
                const oversized = serializedBytes > MAX_TURN_REPLY_BYTES, hitTokenLimit = meta?.finishReason === "length" || meta?.finishReason === "max_tokens";
                if (!oversized && !hitTokenLimit) return null;
                return { text: finalContent, rawBytes, serializedBytes, meta, oversized, hitTokenLimit, trigger: oversized && hitTokenLimit ? "size_and_output_token_limit" : oversized ? "size" : "output_token_limit" };
            };
            const canFeedback = () => turnState.pendingActions.length === 0 && turnState.queuedActions.length === 0 && this.config.workflowAgentChild !== true && typeof finalContent === "string" && !answerAsksParent(finalContent);
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunToCorr
            let triesRun = 0, settled = false;
            for (let attempt = 1; attempt <= MAX_OVERSIZED_REPLY_CORRECTIONS; attempt++) {
                const cur = inspectContent();
                if (!cur || !canFeedback() || !canSendCorrection()) break;
                triesRun = attempt;
                emitOversized(buildOversizedReplyEvent({ rawBytes: cur.rawBytes, jsonBytes: cur.serializedBytes, limitBytes: MAX_TURN_REPLY_BYTES, trigger: cur.trigger, attempt, action: "asked_to_shorten", meta: cur.meta }));
                let sent = false, sendAccepted = false;
                try {
                    sent = await runCorrection({ prompt: buildOversizedReplyFeedback({ rawBytes: cur.rawBytes, jsonBytes: cur.serializedBytes, limitBytes: MAX_TURN_REPLY_BYTES, hitTokenLimit: cur.hitTokenLimit, outputTokens: cur.meta?.outputTokens }) },
                        { beforeSend: () => { finalContent = undefined; finalContentMeta = null; stepUsage = null; awaitingUsageForContent = false; }, afterSend: () => { sendAccepted = true; } });
                } catch (corrErr: any) {
                    if (sendAccepted || opts?.turnControl?.heldFailure?.() != null || await this.transportLossOf(corrErr) || this.stopRequest || this.runInterrupt?.reason != null || opts?.mayStillSend?.() === false || guardExpired) throw corrErr;
                    finalContent = cur.oversized ? truncateReplyText(cur.text).text : truncateTokenLimitText(cur.text).text;
                    finalContentMeta = null; settled = true; break;
                }
                if (sent && textEmittedToolCallRef.current) { const e = await settleTextToolCalls(); if (e) return e; }
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla CorrErrEvent, CorrNoText
                const runError = collectedEvents.slice(correctionEventsFrom).find((e) => e.eventType === "session.error" && !isEmptyAnswerQueryError(e.data)) ?? null;
                const failed = lastStepFailedEmpty || runError !== null;
                if (!sent || typeof finalContent !== "string" || !finalContent.trim()) {
                    // The earlier answer stands only for a correction that said nothing: not for one that failed, or that waits.
                    // A schedule alone is no other answer: the earlier one goes out with it.
                    // The held-back query error is a failure only for a run without text, as at the end of a turn.
                    const endError = runError ?? (deferredSessionError !== deferredBeforeCorrection ? deferredSessionError : null);
                    if (sent && (failed || endError || turnState.pendingActions.length > 0)) {
                        if (failed && !endError && turnState.pendingActions.length === 0) return failModelStepError();
                        correctionError = endError; finalContent = undefined; finalContentMeta = null; settled = true; break;
                    }
                    finalContent = cur.oversized ? truncateReplyText(cur.text).text : truncateTokenLimitText(cur.text).text;
                    finalContentMeta = null; settled = true; break;
                }
                if (failed) break;
            }
            const remaining = settled ? null : inspectContent();
            if (remaining && (turnState.pendingActions.length === 0 || turnState.pendingActions[0].type === "wait" || turnState.pendingActions[0].type === "signal_wait" || turnState.pendingActions[0].type === "spawn_agent")) {
                emitOversized(buildOversizedReplyEvent({ rawBytes: remaining.rawBytes, jsonBytes: remaining.serializedBytes, limitBytes: MAX_TURN_REPLY_BYTES, trigger: remaining.trigger, attempt: triesRun + 1, action: "cut", meta: remaining.meta }));
                finalContent = remaining.oversized ? truncateReplyText(remaining.text).text : truncateTokenLimitText(remaining.text).text;
                finalContentMeta = null;
            }
            for (const act of [...turnState.pendingActions, ...turnState.queuedActions] as any[]) {
                const reason = act?.type === "cron_at" ? act.schedule?.reason : act?.reason;
                const limit = act?.type === "cron" || act?.type === "cron_at" ? MAX_CRON_REASON_BYTES : MAX_WAIT_REASON_BYTES;
                if (typeof reason === "string" && jsonBytes(reason) > limit) emitOversized(buildOversizedReplyEvent({ field: "reason", rawBytes: jsonBytes(reason), limitBytes: limit, action: "cut" }));
            }
            turnRanToEnd = true;
        } catch (err: any) {
            this.closeSteerGate();
            closeReminderForGuardOrEnd();
            const errMsg = err.message ?? String(err);
            // The tool told the model that its change was accepted: a folder
            // (review F8) or a schedule. A turn that then fails still carries
            // it, and the orchestration applies it before the next attempt.
            const accepted = acceptedChanges(turnState);
            const acceptedChange = accepted.length > 0 ? { queuedActions: accepted } : {};
            // Issue 329: the runtime process exited. Nothing can be aborted or
            // awaited on its closed connection; the turn settles at once as a
            // retryable transport-loss error. The message matches
            // isCopilotConnectionClosedError(), so the activity drops this
            // warm session without committing its snapshot, and the
            // orchestration retries on a fresh runtime from the last
            // committed snapshot.
            const runtimeExit = this.runtimeWatch?.exit() ?? null;
            if (runtimeExit || errMsg.includes(COPILOT_RUNTIME_EXIT_MARKER)) {
                return {
                    type: "error",
                    message: runtimeExit ? copilotRuntimeExitMessage(runtimeExit) : errMsg,
                    transportLoss: true,
                    events: collectedEvents,
                    ...acceptedChange,
                } as any;
            }
            // Review RT-F1: a turn-control admission failure fails the turn as a retryable error (never stopped: a foreign or
            // unreadable Stop is not applied). The model run it was waiting on is aborted and settled first (or reported
            // unsettled), so nothing of it runs on after this result.
            const controlFailure = opts?.turnControl?.heldFailure?.() ?? null;
            if (controlFailure) {
                if (runLive) await this.quiesceAfterControlFailure(this.steer);
                return { type: "error", message: errMsg, ...acceptedChange } as any;
            }
            // Inactivity watchdog — the CLI subprocess is presumed dead or
            // wedged (the probe found no live background work). Settle as a
            // retryable transport-loss error: the message matches
            // isCopilotConnectionClosedError(), so the orchestration retries
            // on a fresh subprocess and lossy-hands-off after bounded
            // attempts. This is the zombie-turn fix — the activity must settle.
            // Issue 478: the retry may land on another worker, so nothing of
            // this turn may survive it: end the turn's background shells here,
            // on the worker that owns them, before the error returns.
            if (errMsg.includes(TURN_INACTIVITY_ERROR_MARKER)) {
                await this.unwindAfterGuardLoss("inactivity timeout", 0, reminderState.inFlight > 0 || reminderState.unconfirmed.size > 0, opts?.trace);
                return {
                    type: "error",
                    message: errMsg,
                    events: collectedEvents,
                    ...acceptedChange,
                } as any;
            }
            // Timeout — kill it
            if (errMsg.includes("timed out")) {
                // First, as a Stop does: a call that still waits for its sandbox is not sent any more.
                turnState.commands?.abort(new EndCommands("The time of the turn is over."));
                // The list before the abort is only for the log. A session with a sandbox has no shell here, and must not wait for
                // it: a sandbox command that just ended would let the model start one more step.
                await this.unwindAfterGuardLoss("turn timeout", this.config.toolsSandboxManaged ? 0 : Math.min(WATCHDOG_PROBE_TIMEOUT_MS, 2_000), reminderState.inFlight > 0 || reminderState.unconfirmed.size > 0, opts?.trace);
                // A shell the turn started keeps writing after the abort.
                // Cancel it before the turn returns, so a retry does not race
                // it (test F10). Issue 478: for every session, not only
                // workspace sessions — a leaked shell outlives the runtime
                // either way.
                return { ...await this.endAtTimeLimit(), ...acceptedChange };
            }
            // Issue 329 (review S1/S3): a send rejected because the runtime's
            // connection is gone (stdio closed, the exit following within the
            // grace, or the SDK's disconnect wording) is a transport loss too.
            // Any tool action the turn queued is dropped with it: the retry
            // re-runs the turn from the last committed snapshot.
            const lost = await this.transportLossOf(err);
            if (lost) {
                return { type: "error", message: lost, transportLoss: true, events: collectedEvents, ...acceptedChange } as any;
            }
            // Other send() errors — check if any handler aborted first
            if (turnState.pendingActions.length === 0) {
                return { type: "error", message: errMsg, ...acceptedChange } as any;
            }
        } finally {
            // Clear guard timers so a settled turn leaves nothing armed.
            // Issue 478: the flag also stops a watchdog probe that settles
            // after the turn from re-arming a fresh timer.
            turnSettled = true;
            pendingWaitStaleAfterIdle = false;
            reminderState.ended = true;
            closeReminderForGuardOrEnd();
            if (turnTimeoutTimer) clearTimeout(turnTimeoutTimer);
            if (inactivityTimer) clearTimeout(inactivityTimer);
            // Abort/error paths may never emit session.idle. Clear the retained
            // live row anyway so reconnecting viewers cannot see stale text.
            liveTurn?.finishTurn();
            liveTurn?.dispose();
            nativeTasks?.finish(this.stopRequest ? "cancelled" : "interrupted");
            this.activeTurnEmitDiagnostic = null;
            this.activeTurnWorkflowStopGate = null;
            // Always clean up subscriptions
            for (const unsub of unsubscribers) unsub();
            // The output tail of a call that never completed (an abort, an
            // error, a timeout) is recorded too, and no flush timer survives.
            shellOutput?.flushAll();
            reportLateToolCallPieces();
            // F-C3: a turn that did not run to its end (a failure, a timeout) records the held error as before.
            if (quietedEmptyAnswer !== null && !turnRanToEnd) {
                const held: CapturedEvent = quietedEmptyAnswer;
                quietedEmptyAnswer = null;
                collectedEvents.push(held);
                if (opts?.onEvent) { try { opts.onEvent(held); } catch {} }
            }
        }

        // F-C3: the held empty-answer error is dropped only for a turn that ended with nothing: no content, no tool call
        // and no tool action, no other error, no corrective prompt and no steer. Otherwise it is recorded as before.
        const isPureEmptyTurn = (): boolean => (
            !finalContent
            && !sawAnswerText
            && deferredSessionError === null
            && turnState.pendingActions.length === 0
            && !collectedEvents.some(e => e.eventType === "tool.execution_start" || e.eventType === "session.error"
                || e.eventType === "runtime.tool_call_as_text" || e.eventType === "runtime.required_tool_not_invoked"
                || e.eventType === "runtime.workflow_step_reminded" || e.eventType === "runtime.model_step_error")
            && (this.steer?.sends ?? 0) === 0
        );
        // Copilot runtime 1.0.119 (SDK v2) natively suppresses the "No response was returned" query error whenever
        // MessageOptions.source is non-user ("system", "agent-*", "automation-*"). Restore exact F-C3 parity on v2:
        // quietEmptyAnswer turns still emit session.empty_answer, while non-quiet turns (e.g. workflow type=ended)
        // still fail with "No response was returned" and retry.
        if (
            turnRanToEnd
            && quietedEmptyAnswer === null
            && initialV2MessageSource
            && initialV2MessageSource !== "user"
            && isPureEmptyTurn()
            && collectedEvents.some(e => e.eventType === "assistant.turn_start" || e.eventType === "assistant.usage")
        ) {
            const syntheticEmptyError: CapturedEvent = {
                eventType: "session.error",
                data: {
                    errorType: "query",
                    errorCode: "empty_turn",
                    message: "No response was returned. Send your message again to retry.",
                },
            };
            if (opts?.quietEmptyAnswer === true) {
                quietedEmptyAnswer = syntheticEmptyError;
            } else {
                collectedEvents.push(syntheticEmptyError);
                if (opts?.onEvent) { try { opts.onEvent(syntheticEmptyError); } catch {} }
            }
        }
        if (quietedEmptyAnswer !== null) {
            if (!isPureEmptyTurn()) {
                const held: CapturedEvent = quietedEmptyAnswer;
                quietedEmptyAnswer = null;
                collectedEvents.push(held);
                if (opts?.onEvent) { try { opts.onEvent(held); } catch {} }
            }
        }

        // Check what ended the turn
        if (turnState.pendingActions.length > 0) {
            const [firstAction, ...remainingActions] = turnState.pendingActions;
            const combinedQueuedActions = [...turnState.queuedActions, ...remainingActions];
            const queuedActions = combinedQueuedActions.length > 0 ? combinedQueuedActions : undefined;

            switch (firstAction.type) {
                case "completed":
                    return { ...firstAction, events: collectedEvents, queuedActions };
                case "input_required":
                    return { ...firstAction, events: collectedEvents, queuedActions };
                case "wait":
                case "signal_wait":
                    return { ...firstAction, content: finalContent, events: collectedEvents, queuedActions };
                case "cron":
                    return { ...firstAction, events: collectedEvents, queuedActions };
                case "spawn_agent":
                    return { ...firstAction, content: finalContent, events: collectedEvents, queuedActions };
                case "message_agent":
                case "check_agents":
                case "wait_for_agents":
                case "list_sessions":
                case "complete_agent":
                case "cancel_agent":
                case "delete_agent":
                case "set_workspace":
                    return { ...firstAction, events: collectedEvents, queuedActions };
                default:
                    break;
            }
        }

        const completedQueuedActions = turnState.queuedActions.length > 0 ? turnState.queuedActions : undefined;

        if (deferredSessionError && !finalContent) {
            collectedEvents.push(deferredSessionError);
            if (opts?.onEvent) {
                try { opts.onEvent(deferredSessionError); } catch {}
            }
        }

        // F-C3: a root session's system-only turn (a child digest or a wake) that the model answered with nothing is a
        // completed turn with no content: no error status, no retry, no session warning. The activity list shows one line
        // (session.empty_answer), and the worker trace says so. The same for a root session's turn that answers only
        // workflow notices that say they need no answer (quietEmptyAnswerKind "workflow_notice", owner dump 2026-11-06).
        if (quietedEmptyAnswer !== null) {
            const cliMessage = String((quietedEmptyAnswer.data as any)?.message ?? "").slice(0, 200);
            const notice = opts?.quietEmptyAnswerKind === "workflow_notice";
            const what = notice ? "a workflow notice that needs no answer" : "a system-only turn";
            opts?.trace?.(`[runTurn] session=${this.sessionId} the model answered ${what} with nothing; `
                + `the turn is completed without an answer (${cliMessage})`);
            const note: CapturedEvent = {
                eventType: "session.empty_answer",
                data: { text: `The model answered ${what} with nothing; the turn ended without an answer.`, cliMessage,
                    ...(notice ? { kind: "workflow_notice" } : {}) },
            };
            collectedEvents.push(note);
            if (opts?.onEvent) { try { opts.onEvent(note); } catch {} }
            return {
                type: "completed",
                content: "",
                events: collectedEvents,
                ...(turnState.cycleReport ? { cycleReport: turnState.cycleReport } : {}),
                queuedActions: completedQueuedActions,
            };
        }

        // Check if the SDK emitted a session.error — if so, treat as an error
        // even though session.idle fired (the SDK fires idle after retries exhaust).
        // PR 270: a Workflow agent session's turn (opts.sessionErrorEndsTurn) ends as an error even after text: a step whose
        // session's model failed must not end its turn "completed" in silence, so its retries and failure report apply.
        const sessionError = correctionError ?? collectedEvents.find(e => e.eventType === "session.error");
        if (sessionError && (!finalContent || opts?.sessionErrorEndsTurn === true)) {
            const errData: any = sessionError.data ?? {};
            const errMsg = errData.message ?? errData.stack ?? "Unknown session error";
            const accepted = acceptedChanges(turnState);
            return {
                type: "error",
                message: `Execution failed: ${errMsg}`,
                events: collectedEvents,
                ...(accepted.length > 0 ? { queuedActions: accepted } : {}),
            } as any;
        }

        if (hasUnrecoveredModelStepError()) {
            return failModelStepError();
        }

        return {
            type: "completed",
            content: finalContent ?? "(no response)",
            events: collectedEvents,
            ...(turnState.cycleReport ? { cycleReport: turnState.cycleReport } : {}),
            queuedActions: completedQueuedActions,
        };
    }

    /**
     * Abort the current in-flight message.
     * Session remains alive for future runTurn() calls.
     */
    abort(): void {
        this.closeSteerGate();
        this.noteRunInterrupted("aborted", true);
        void Promise.resolve(this.copilotSession.abort()).catch(() => {});
    }

    /**
     * Destroy the session — release resources, flush to disk. Issue 385: a kill of shells the runtime's exit left reads
     * and signals nothing after `deadline` (Date.now() ms), when the caller has one.
     */
    async destroy({ deadline }: { deadline?: number } = {}): Promise<void> {
        this.closeWorkflowTools();
        this.closeShellListing({ deadline });
        await this.copilotSession.disconnect();
    }

    /**
     * Issue 385: no later kill follows for this handle's shells (its destroy, or after a worker shutdown's kill): stop
     * listing them. With `killLeft`, kill now, until `deadline`, what the runtime's exit left for a teardown that ran
     * no kill after it. Shells still listed (their cancel failed) are killed if the runtime exits later, as far as the
     * table can be read.
     */
    closeShellListing({ killLeft = true, deadline }: { killLeft?: boolean; deadline?: number } = {}): void {
        this.stopListingShells?.();
        this.stopListingShells = null;
        this.shutdownShells = null;
        const exit = this.lostShellsLeft && killLeft ? this.runtimeWatch?.exit() : null;
        this.lostShellsLeft = false;
        if (exit) this.endShellsOfLostRuntime(exit, { atExit: false, deadline });
        if (this.knownShells.length === 0) this.stopShellsExitWatch();
    }

    /** Session workspaces: the running turn's state, read by the native deny hook. */
    private activeTurnState: TurnState | null = null;

    /**
     * Session workspaces: where a change stands in the running turn.
     * "accepted": set_session_workspace was accepted, so every further tool
     * call is refused. "requested": it was called and has not answered yet,
     * so the calls after it in the same message are refused.
     */
    workspaceChangeState(): "none" | "requested" | "accepted" {
        const turn = this.activeTurnState;
        if (!turn) return "none";
        if (turn.pendingActions.some((action) => action.type === "set_workspace")) return "accepted";
        if (this.config.toolsSandboxManaged && turn.queuedActions.some((action) => action.type === "set_workspace_extra")) return "accepted";
        return turn.workspaceChangeRequested === true ? "requested" : "none";
    }

    /**
     * Session workspaces: the deny hook saw a set_session_workspace call.
     * The CLI runs every pre-tool hook of a model message before any
     * handler, so a call sent after it in the same message would otherwise
     * run in the old folder after the model asked to move (review R3).
     */
    noteWorkspaceChangeRequested(): void {
        if (this.activeTurnState) this.activeTurnState.workspaceChangeRequested = true;
    }

    /** Running or idle background shells and agent tasks (the WORKSPACE_BUSY check). */
    async activeBackgroundTasks(): Promise<Array<{ id: string; type: string }>> {
        const tasks = (await this.copilotSession.rpc.tasks.list()).tasks ?? [];
        return tasks
            .filter((task) => backgroundTaskRuns(task, this.processHost))
            .map((task: any) => ({ id: String(task.id), type: String(task.type) }));
    }

    /**
     * Issues 478, 467 and 625: the live tasks of the CLI that hold the turn open. [] when it has none, null when it does not
     * answer. A responsive rpc.tasks.list() proves the JSON-RPC channel is not wedged, and backgroundTaskHoldsTurn() proves
     * the task is real (shell pids are checked against the process table). Bounded by `timeoutMs` so a genuinely hung RPC
     * still fails the turn fast. The CLI lists no sandbox call: the watchdog asks sandboxCallRuns() too. Never throws.
     */
    private async probeTurnHoldingTasks(timeoutMs: number, onFail?: (reason: string) => void): Promise<TurnHoldingTask[] | null> {
        if (this.runtimeWatch?.exit()) return null;
        if (typeof this.copilotSession?.rpc?.tasks?.list !== "function") return [];
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            const list = Promise.resolve().then(() => this.copilotSession.rpc.tasks.list()).then((r) => (r?.tasks ?? [])
                .filter((t) => backgroundTaskHoldsTurn(t as BackgroundTaskRow, this.processHost))
                .map((t) => summarizeBackgroundTask(t as BackgroundTaskRow)));
            const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); (timer as any).unref?.(); });
            const tasks = await Promise.race([list, timedOut]);
            if (tasks === null) { onFail?.(`did not answer within ${timeoutMs}ms`); return null; }
            return this.runtimeWatch?.exit() ? null : tasks;
        } catch (err: any) { onFail?.(`failed (${err?.message ?? err})`); return null; }
        finally { if (timer) clearTimeout(timer); }
    }

    private async abortBounded(timeoutMs = TURN_LOSS_ABORT_TIMEOUT_MS): Promise<{ status: "ok" | "rejected" | "timeout"; error?: string }> {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            return await Promise.race([
                Promise.resolve().then(() => this.copilotSession.abort()).then(
                    () => ({ status: "ok" as const }),
                    (err: unknown) => ({ status: "rejected" as const, error: err instanceof Error ? err.message : String(err) }),
                ),
                new Promise<{ status: "timeout" }>((resolve) => { timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs); (timer as any).unref?.(); }),
            ]);
        } finally { if (timer) clearTimeout(timer); }
    }

    private async unwindAfterGuardLoss(reason: string, preAbortProbeMs: number, reminderPending: boolean, trace?: (m: string) => void): Promise<void> {
        const preAbortTasks = preAbortProbeMs > 0 ? ((await this.probeTurnHoldingTasks(preAbortProbeMs)) ?? []) : [];
        let sawSessionIdle = false, sawAbortedIdle = false;
        const offs = [
            (this.copilotSession as any).on?.("session.idle", (e: any) => { if (!isNativeChildEvent(e)) sawSessionIdle = true; }),
            (this.copilotSession as any).on?.("assistant.idle", (e: any) => { if (!isNativeChildEvent(e) && e?.data?.aborted === true) sawAbortedIdle = true; }),
        ];
        let abortOutcome: { status: "ok" | "rejected" | "timeout"; error?: string } = { status: "ok" };
        try {
            abortOutcome = await this.abortBounded();
            if (abortOutcome.status === "timeout") trace?.(`[runTurn] session=${this.sessionId} abort() did not settle within ${TURN_LOSS_ABORT_TIMEOUT_MS}ms after ${reason}; marking run unsettled`);
            else if (abortOutcome.status === "rejected") trace?.(`[runTurn] session=${this.sessionId} abort() failed after ${reason} (${abortOutcome.error ?? "unknown error"}); marking run unsettled`);
            await this.endTurnShellsAfterLoss({}, { trace, reason, preAbortTasks, abortResolved: abortOutcome.status === "ok" });
        } finally { for (const off of offs) { try { off?.(); } catch {} } }
        if (abortOutcome.status !== "ok" || reminderPending || (!sawSessionIdle && !sawAbortedIdle)) this.unsettledRun = true;
        else if (!sawSessionIdle && sawAbortedIdle) this.staleIdlePending = true;
    }

    /** The CLI does this itself for a command on the Worker. Nothing waits for it, and an error is only logged. */
    private moveSandboxCallsToBackground(turnSignal: AbortSignal): void {
        if (turnSignal.aborted) return;
        this.config.toolsSandboxManaged?.moveWaitingCallsToBackground?.(turnSignal).catch((err: unknown) => {
            console.error(`[ManagedSession] moving sandbox commands to the background failed for ${this.sessionId}: ${String((err as Error)?.message ?? err)}`);
        });
    }

    private sandboxCallRuns(): boolean {
        const signal = this.activeTurnState?.commands?.signal;
        return signal !== undefined && this.config.toolsSandboxManaged?.hasRunningCall?.(signal) === true;
    }

    /**
     * Issue 478 / 431: end the session's background tasks after a turn loss (watchdog, wall-clock cap, lost activity
     * lock, or terminal cancel) so no shell survives into a retry on another worker or on a warm session without a
     * session store. Cancels through the CLI under `deadlineMs` (reserving `TURN_LOSS_KILL_RESERVE_MS` for the
     * fallback); when the runtime already exited or the CLI cannot confirm (hung RPC, deadline passed, or runtime exit
     * mid-cancel), kills the shells last listed while the runtime ran by pid and process scope. Never throws.
     * `logOpts`: what the caller knows about the tasks before its abort, for the line in the log.
     * @internal
     */
    async endTurnShellsAfterLoss(
        { deadlineMs = TURN_LOSS_SHELL_CANCEL_MS, rounds = 3 }: { deadlineMs?: number; rounds?: number } = {},
        logOpts?: { trace?: (m: string) => void; reason?: string; preAbortTasks?: ReadonlyArray<TurnHoldingTask>; abortResolved?: boolean },
    ): Promise<void> {
        const host = this.processHost ?? defaultProcessHost(), deadline = host.now() + deadlineMs;
        const reserveMs = Math.min(TURN_LOSS_KILL_RESERVE_MS, Math.floor(deadlineMs / 4));
        const ended = new Map<string, TurnHoldingTask>();
        const recordEnded = (t: TurnHoldingTask) => { const prev = ended.get(t.id); if (!prev || (prev.partial && !t.partial)) ended.set(t.id, t); };
        const logEnded = () => { if (logOpts?.trace && ended.size > 0) logOpts.trace(`[runTurn] session=${this.sessionId} ended ${ended.size} background task(s) after ${logOpts.reason ?? "turn loss"}: ${formatTurnHoldingTasks([...ended.values()], host.now())}`); };
        const fallbackKill = (): void => {
            try {
                const { shells, results } = this.killListedKnownShells({ deadline, retryLater: this.stopListingShells !== null });
                if (this.runtimeLost) this.lostShellsLeft = false;
                shells.forEach((shell, i) => {
                    if (!results[i]?.killed) return;
                    const label = this.knownShellLabels.get(listedShellTask(shell));
                    recordEnded({
                        id: label?.id ?? `pid-${shell.pid}`, type: "shell", description: label?.description ?? `pid ${shell.pid}`,
                        startedAt: typeof shell.startedAt === "string" || typeof shell.startedAt === "number" ? shell.startedAt : undefined,
                        ...(results[i].confirmed ? {} : { partial: true }),
                    });
                });
                this.pruneKnownShellLabels();
            } catch {}
        };
        if (this.runtimeLost) { fallbackKill(); logEnded(); return; }
        try {
            const cancelMs = Math.max(0, deadlineMs - reserveMs);
            this.cancelTaskHooks = {
                onFirstList: (ids) => { if (logOpts?.abortResolved && logOpts.preAbortTasks) for (const t of logOpts.preAbortTasks) if (!ids.has(t.id)) recordEnded(t); },
                onEnded: recordEnded,
            };
            try {
                await this.cancelBackgroundTasks({ rounds, cancelWaitMs: Math.min(TASK_CANCEL_WAIT_MS, Math.floor(cancelMs / 2)), deadline: deadline - reserveMs });
            } finally { this.cancelTaskHooks = null; }
            this.shellsCancelled();
            logEnded();
            return;
        } catch {}
        fallbackKill();
        logEnded();
    }

    /**
     * The folders this turn attached (working folder first, then extra folders), as the provider gave their paths.
     * After set_session_workspace changed extra folders in this turn, an added or replaced folder counts at its new
     * path, a replaced or removed folder's old path no longer counts, and the working folder stays as it was.
     */
    private workspaceFileRoots(turnState?: TurnState): string[] {
        const attach = this.config.workspaceAttach;
        const unique = (paths: string[]) => [...new Set(paths.filter((entry) => typeof entry === "string" && entry.length > 0))];
        if (turnState?.workspaceDraft === undefined) {
            if (!attach) return [];
            const paths = attachedFoldersOf(attach).map((folder) => folder.path);
            if (attach.realPath) paths.push(attach.realPath);
            return unique(paths);
        }
        const paths: string[] = [];
        // The working folder changes only after the turn ends.
        if (attach?.path) paths.push(attach.path);
        if (attach?.realPath) paths.push(attach.realPath);
        const draftExtras = turnState.workspaceDraft?.extra ?? {};
        const draftPaths = turnState.workspaceDraftPaths;
        for (const name of Object.keys(draftExtras)) {
            if (draftPaths && Object.prototype.hasOwnProperty.call(draftPaths, name)) {
                paths.push(draftPaths[name]);
            } else {
                const prev = attach?.extras?.find((extra) => extra.name === name);
                if (prev?.path) paths.push(prev.path);
            }
        }
        for (const name of attach?.defaultExtras ?? []) {
            if (Object.prototype.hasOwnProperty.call(draftExtras, name)) continue;
            const def = attach?.extras?.find((extra) => extra.name === name);
            if (def?.path) paths.push(def.path);
        }
        return unique(paths);
    }

    /** Session workspaces: this session's workspace and its last attach on this worker. */
    getWorkspaceState(): {
        workspace?: ManagedSessionConfig["workspace"];
        attach?: ManagedSessionConfig["workspaceAttach"];
        adoption?: ManagedSessionConfig["workspaceAdoption"];
    } {
        return { workspace: this.config.workspace, attach: this.config.workspaceAttach, adoption: this.config.workspaceAdoption };
    }

    /**
     * Session workspaces: the adoption last recorded as a
     * session.workspace_adopted event, as known to this handle. undefined:
     * not known here yet (read the event); null: nothing was ever adopted.
     */
    private recordedAdoption: import("./types.js").WorkspaceAdoptionReport | null | undefined;

    /** Session workspaces (section 4.10): optional extra folders this handle ran without in its last turn. */
    private extrasMissingLastTurn = new Set<string>();

    /**
     * Record which optional extra folders this turn runs without, and return
     * the attached ones that were missing in this handle's last turn.
     */
    noteExtraAvailability(missing: string[], attached: string[]): string[] {
        const back = attached.filter((name) => this.extrasMissingLastTurn.has(name));
        this.extrasMissingLastTurn = new Set(missing);
        return back;
    }

    getRecordedAdoption(): import("./types.js").WorkspaceAdoptionReport | null | undefined {
        return this.recordedAdoption;
    }

    setRecordedAdoption(report: import("./types.js").WorkspaceAdoptionReport | null): void {
        this.recordedAdoption = report;
    }

    /**
     * Section 4.11: the default folders last recorded as a
     * session.workspace_defaults event, as known to this handle. undefined:
     * not known here yet (read the event); null: none recorded.
     */
    private recordedDefaults: import("./types.js").WorkspaceDefaultsRecord | null | undefined;

    getRecordedDefaults(): import("./types.js").WorkspaceDefaultsRecord | null | undefined {
        return this.recordedDefaults;
    }

    setRecordedDefaults(record: import("./types.js").WorkspaceDefaultsRecord | null): void {
        this.recordedDefaults = record;
    }

    /**
     * Session workspaces: the record's folders last recorded as a
     * session.workspace_opened event, as known to this handle
     * (workspaceOpenedKey). undefined: not known here yet (read the event);
     * null: none recorded.
     */
    private recordedOpened: string | null | undefined;

    getRecordedOpened(): string | null | undefined {
        return this.recordedOpened;
    }

    setRecordedOpened(key: string | null): void {
        this.recordedOpened = key;
    }

    /** The host's process table, for the shell kills below. Tests inject a fake. @internal */
    processHost?: ProcessHost;

    /**
     * Cancel every background shell (attached or detached) and agent task
     * that is running or idle, then list again until none remain.
     * disconnect() leaves them running; only rpc.tasks.cancel stops them
     * (docs/proposals/session-workspaces.md 4.5). After each round, what is
     * left of a cancelled shell's own session or process group is killed, so
     * a daemon it started does not outlive it (process-tree.ts).
     * Returns how many cancels were sent. Throws if tasks remain after the
     * last round.
     *
     * The cancels of one round are sent together and waited for at most
     * `cancelWaitMs`, so one that never answers holds back neither the
     * others nor the kills. `deadline` (ms since the epoch) bounds the whole
     * call: after it nothing more is listed, waited for or signalled, even
     * when the caller has stopped waiting, and the call throws. A process is
     * signalled only while its pid runs the process bound when the shell was
     * listed (same start time); when that cannot be told, nothing is killed.
     *
     * `startedWithin` ({ since, until }, ms since the epoch) limits the
     * cancel to tasks the CLI reports as started in that window, for example
     * the tasks of one stopped turn. The upper bound keeps a slow task list,
     * or a cancel still running after its caller gave up, off the tasks of a
     * later turn. A task without a readable `startedAt` is kept: nothing is
     * killed on missing data. A list of windows takes the tasks started in
     * any of them. `select` (a workflow script state's own tasks, by id or
     * start time; E1c) replaces `startedWithin` when given.
     */
    async cancelBackgroundTasks({ rounds = 5, pauseMs = 200, cancelWaitMs = TASK_CANCEL_WAIT_MS, deadline = Number.POSITIVE_INFINITY, startedWithin, select }: {
        rounds?: number; pauseMs?: number; cancelWaitMs?: number; deadline?: number;
        startedWithin?: { since: number; until: number } | ReadonlyArray<{ since: number; until: number }>;
        select?: (task: { id: string; startedAt?: unknown }) => boolean;
    } = {}): Promise<number> {
        const hooks = this.cancelTaskHooks ?? undefined;
        if (hooks) this.cancelTaskHooks = null;
        const windows: ReadonlyArray<{ since: number; until: number }> | null = startedWithin === undefined ? null
            : "since" in startedWithin ? [startedWithin] : startedWithin;
        const startedInScope = (task: { startedAt?: unknown }) => {
            if (!windows) return true;
            const at = typeof task.startedAt === "string" ? Date.parse(task.startedAt)
                : typeof task.startedAt === "number" ? task.startedAt : Number.NaN;
            return Number.isFinite(at) && windows.some(window => at >= window.since && at <= window.until);
        };
        const active = (task: { id?: unknown; type?: string; status?: string; pid?: unknown; startedAt?: unknown }) => backgroundTaskRuns(task, host, deadline)
            && (select ? select({ id: String(task.id), startedAt: task.startedAt }) : startedInScope(task));
        const host = this.processHost ?? defaultProcessHost();
        const left = () => Math.max(0, deadline - host.now());
        const wait = (work: Promise<unknown> | null, ms: number) => new Promise<void>((resolve) => {
            if (!Number.isFinite(ms)) {
                void work?.then(() => resolve(), () => resolve());
                return;
            }
            const timer = setTimeout(resolve, ms);
            void work?.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
        });
        const list = async () => {
            if (left() <= 0) throw new Error("background task cancel passed its deadline");
            const listing = Promise.resolve(this.copilotSession.rpc.tasks.list());
            if (Number.isFinite(deadline)) {
                let settled = false;
                void listing.then(() => { settled = true; }, () => { settled = true; });
                // A timer may fire a moment before the clock reaches the deadline: wait again rather than for ever.
                while (!settled && left() > 0) await wait(listing, left());
                if (!settled) throw new Error("background task cancel passed its deadline");
            }
            const answer = await listing;
            // Issue 385 (review V-1): a list answered after the runtime exited may name a pid the host gave to another
            // process; nothing is bound or killed from it. The caller ends the shells listed while the runtime ran.
            if (this.runtimeLost) throw new Error("the Copilot runtime exited while its tasks were listed");
            return (answer.tasks ?? []).filter(active);
        };
        // Bound once per task, while its shell runs; a later round reuses the binding.
        const bindings = new Map<string, { pid: number; identity?: ProcessIdentity; scope?: ShellProcessScope }>();
        // Cancels the CLI confirmed in a round that did not pause after them. If one is still listed, the CLI has not
        // caught up yet: pause once and list again, rather than spend a round on it.
        const unsettled = new Set<string>();
        const settledList = async () => {
            const tasks = await list();
            const lagging = tasks.some((task) => unsettled.has(String(task.id)));
            unsettled.clear();
            if (!lagging) return tasks;
            await wait(null, Math.min(pauseMs, left()));
            return list();
        };
        let cancelled = 0, sawFirstList = false;
        for (let round = 0; round < rounds; round++) {
            const tasks = await settledList();
            if (!sawFirstList) { sawFirstList = true; hooks?.onFirstList?.(new Set(tasks.map((t) => String(t.id)))); }
            if (tasks.length === 0) return cancelled;
            // Taken before the cancel: once the shell dies it leaves the list, and its descendants that left its tree
            // would be out of reach.
            const unbound = tasks.filter((task) => {
                const pid = (task as { pid?: unknown }).pid;
                return task.type === "shell" && typeof pid === "number" && bindings.get(String(task.id))?.pid !== pid;
            });
            // Issue 456: no table read starts after the deadline. With a deadline, a shell is bound only from a table
            // read in time: bindShellProcess given none would read the whole table again, for each shell.
            const snapshot = unbound.length > 0 && left() > 0 ? host.snapshot(deadline) : undefined;
            if (snapshot || !Number.isFinite(deadline)) for (const task of unbound) {
                const pid = (task as { pid?: unknown }).pid as number;
                bindings.set(String(task.id), { pid, ...bindShellProcess(pid, task.startedAt, { host, snapshot, deadline }) });
            }
            // A binding left from the pid the task reported before is not this shell's; a later round binds it.
            else for (const task of unbound) bindings.delete(String(task.id));
            const confirmed = tasks.map(() => false);
            const answers = tasks.map((task, i) => (async () => {
                confirmed[i] = (await this.copilotSession.rpc.tasks.cancel({ id: task.id }))?.cancelled === true;
            })().catch(() => { /* listed again below */ }));
            await wait(Promise.all(answers), Math.min(cancelWaitMs, left()));
            const answered = [...confirmed];
            const bound = tasks.map((task) => (task.type === "shell" ? bindings.get(String(task.id)) : undefined));
            const trees = left() > 0 && bound.some((binding, i) => !answered[i] && binding?.identity) ? host.snapshot(deadline) : undefined;
            const scopes = new Map<number, ShellProcessScope>();
            for (let i = 0; i < tasks.length; i++) {
                const binding = bound[i];
                if (binding?.scope) scopes.set(binding.scope.id, binding.scope);
                // CLI 1.0.83: after session.abort(), tasks.cancel answers
                // { cancelled: false } and the shell keeps running. Kill the
                // shell and every process below it, while its pid still runs
                // the process bound above.
                if (answered[i] || (binding?.identity && trees
                    && killProcessTree(binding.identity.pid, { identity: binding.identity, deadline, host, snapshot: trees }))) {
                    cancelled++;
                    hooks?.onEnded?.(summarizeBackgroundTask(tasks[i] as BackgroundTaskRow));
                }
            }
            // The cancel ends the shell, not a daemon it started (re-parented to init). Kill what is left of the
            // shell's own session or process group, once the CLI has had a moment to act on the cancel.
            if (scopes.size > 0 || answered.some((ok) => !ok)) await wait(null, Math.min(pauseMs, left()));
            else for (const task of tasks) unsettled.add(String(task.id));
            if (scopes.size > 0) killShellProcessScopes([...scopes.values()], { deadline, host });
        }
        const remaining = await settledList();
        if (remaining.length > 0) {
            throw new Error(`${remaining.length} background task(s) still active after ${rounds} cancel rounds`);
        }
        return cancelled;
    }

    /**
     * This session's running background shells, read without stopping them. A worker shutdown lists them before
     * CopilotClient.stop, which must stay the first thing to end a running model turn, and kills them after the stop
     * with killListedShells: a tool shell runs in its own session and outlives its runtime (#331). A shell in `known`
     * (same pid and start) keeps its binding, so the process table is read only for new shells (#385), and for a known
     * shell bound without its scope, which is tried again a few times while the runtime runs (review C-1). A list
     * answered after the runtime exited throws: nothing is bound then (review T3a). With a `deadline` (host.now() ms),
     * no process read starts after it: a list whose table is not read in full by then throws, as at its caller's timer,
     * and a new shell is listed unbound when the table read fails before it (#456).
     */
    async listBackgroundShells(known: ReadonlyArray<ListedShell> = [], opts: { deadline?: number } = {}): Promise<ListedShell[]> {
        const host = this.processHost ?? defaultProcessHost();
        const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
        const listed = await this.copilotSession.rpc.tasks.list();
        if (this.runtimeLost) throw new Error("the Copilot runtime exited while its shells were listed");
        const tasks = (listed.tasks ?? []).filter((task) =>
            task.type === "shell" && typeof (task as { pid?: unknown }).pid === "number" && backgroundTaskRuns(task, host, opts.deadline));
        if (tasks.length === 0) return [];
        for (const t of tasks) {
            const s = summarizeBackgroundTask(t as BackgroundTaskRow);
            this.knownShellLabels?.set(listedShellTask({ pid: (t as { pid: number }).pid, startedAt: t.startedAt }), { id: s.id, description: s.description });
        }
        const pidOf = (task: object) => (task as { pid?: unknown }).pid as number;
        const earlier = (task: { startedAt?: unknown }) =>
            known.find((shell) => shell.identity && shell.pid === pidOf(task) && shell.startedAt === task.startedAt);
        const rescope = (shell: ListedShell) => !shell.scope && (shell.scopeTries ?? 0) < SCOPE_REBIND_TRIES;
        const needsTable = tasks.some((task) => { const shell = earlier(task); return !shell || rescope(shell); });
        const snapshot = needsTable && host.now() < deadline ? host.snapshot(deadline) : undefined;
        // A table not read in full by the deadline throws, as at the caller's timer: its caller uses the shells listed
        // earlier. On Linux a read cut at the deadline returns the rows it read, marked partial.
        if (needsTable && (!snapshot || snapshot.partial) && !(host.now() < deadline)) throw new Error("the shell list passed its deadline");
        return tasks.map((task) => {
            const pid = pidOf(task);
            const shell = earlier(task);
            if (!shell) {
                // #456: given no table, bindShellProcess reads the whole table again, for each shell; not with a deadline.
                if (!snapshot && Number.isFinite(deadline)) return { pid, startedAt: task.startedAt };
                const bound = bindShellProcess(pid, task.startedAt, { host, snapshot, deadline });
                return { pid, startedAt: task.startedAt, identity: bound.identity, scope: bound.scope };
            }
            if (!rescope(shell)) return shell;
            // Review V-4: a try counts also when the table could not be read, so the tries stay bounded.
            if (!snapshot) return { ...shell, scopeTries: (shell.scopeTries ?? 0) + 1 };
            // Only while the pid still runs the process bound first.
            const info = snapshot.get(pid);
            const scope = info && !info.zombie && info.start === shell.identity!.start
                ? shellProcessScope(pid, task.startedAt, { host, snapshot, deadline }) : undefined;
            return { ...shell, scope, scopeTries: (shell.scopeTries ?? 0) + 1 };
        });
    }

    /**
     * Get conversation messages from the underlying session.
     * copilot-sdk 1.0.6 renamed getMessages() → getEvents() (same
     * "session.getMessages" RPC underneath); keep our wrapper name stable.
     */
    async getMessages(): Promise<unknown[]> {
        return this.copilotSession.getEvents();
    }

    /**
     * Update configuration for the next turn.
     */
    getNativeTaskAccess() { return this.config.nativeTaskAccess; }

    updateConfig(config: Partial<ManagedSessionConfig>): void {
        this.config.capabilityServices = config.capabilityServices;
        this.config.capabilityFingerprint = config.capabilityFingerprint;
        if (config.baseAgentPolicy !== undefined) this.config.baseAgentPolicy = config.baseAgentPolicy;
        if (config.nativeFeatureAllowed !== undefined) this.config.nativeFeatureAllowed = config.nativeFeatureAllowed;
        if (config.featureToolFingerprint !== undefined) this.config.featureToolFingerprint = config.featureToolFingerprint;
        if (config.model !== undefined) this.config.model = config.model;
        if (config.sdkModelName !== undefined) this.config.sdkModelName = config.sdkModelName;
        if (config.canonicalSdkModel !== undefined) this.config.canonicalSdkModel = config.canonicalSdkModel;
        if (config.activeCopilotSdkVersion !== undefined) this.config.activeCopilotSdkVersion = config.activeCopilotSdkVersion;
        // Session workspaces: the fingerprint keeps path and adopt the same
        // for a reused handle; the revision and turn a later release reports
        // move on.
        if (config.workspaceAttach !== undefined) this.config.workspaceAttach = config.workspaceAttach;
        // The record too: extra folders are not in the fingerprint, so a
        // handle outlives changes of them, and its tools must see the record
        // this turn runs with (section 4.10).
        this.config.workspace = config.workspace;
        // And where the tools for artifacts find these folders, here and in the sandbox: as one, so that no part is of an earlier turn.
        if (this.config.toolsSandboxManaged && config.toolsSandboxManaged) this.config.toolsSandboxManaged.artifacts = config.toolsSandboxManaged.artifacts;
        if (config.workspaceAdoption !== undefined) this.config.workspaceAdoption = config.workspaceAdoption;
        if (Object.prototype.hasOwnProperty.call(config, "reasoningEffort")) this.config.reasoningEffort = config.reasoningEffort;
        if (Object.prototype.hasOwnProperty.call(config, "contextTier")) this.config.contextTier = config.contextTier;
        if (config.providerFingerprint !== undefined) this.config.providerFingerprint = config.providerFingerprint;
        if (config.tools !== undefined) this.config.tools = config.tools;
        if (config.systemMessage !== undefined) this.config.systemMessage = config.systemMessage;
        if (config.turnSystemPrompt !== undefined) this.config.turnSystemPrompt = config.turnSystemPrompt;
        if (config.waitThreshold !== undefined) this.config.waitThreshold = config.waitThreshold;
        if (Object.prototype.hasOwnProperty.call(config, "sessionLifetimeId")) this.config.sessionLifetimeId = config.sessionLifetimeId;
        if (config.canReadWorkerDisk !== undefined) this.config.canReadWorkerDisk = config.canReadWorkerDisk;
    }

    requiresInheritedPolicyRebind(config: ManagedSessionConfig): boolean {
        const names = (value: ManagedSessionConfig) => Object.entries(value.hooks ?? {})
            .filter(([, hook]) => typeof hook === "function").map(([name]) => name).sort().join(",");
        return names(this.config) !== names(config);
    }

    requiresModelRebind(config: Partial<ManagedSessionConfig>): boolean {
        const currentModel = this.config.model;
        const nextModel = config.model ?? this.config.model;
        const currentReasoningEffort = this.config.reasoningEffort ?? null;
        const nextReasoningEffort = config.reasoningEffort !== undefined
            ? config.reasoningEffort ?? null
            : this.config.reasoningEffort ?? null;
        // Context tier is a session-creation option on the Copilot side —
        // changing it (like model or effort) requires a fresh CopilotSession.
        const currentContextTier = this.config.contextTier ?? null;
        const nextContextTier = config.contextTier !== undefined
            ? config.contextTier ?? null
            : this.config.contextTier ?? null;
        const currentProviderFingerprint = this.config.providerFingerprint ?? null;
        const nextProviderFingerprint = config.providerFingerprint !== undefined
            ? config.providerFingerprint ?? null
            : currentProviderFingerprint;
        if (config.nativeSubagents !== undefined
            && config.nativeSubagents !== (this.config.nativeSubagents ?? "off")) return true;
        if (config.featureToolFingerprint !== undefined
            && config.featureToolFingerprint !== this.config.featureToolFingerprint) return true;
        return Boolean(
            (currentModel || nextModel)
            && (currentModel !== nextModel
                || currentReasoningEffort !== nextReasoningEffort
                || currentContextTier !== nextContextTier
                || currentProviderFingerprint !== nextProviderFingerprint)
        );
    }

    /** Get the underlying CopilotSession (for direct access when needed). */
    getCopilotSession(): CopilotSession {
        return this.copilotSession;
    }
}

/**
 * Session turn control: the running turn's send gate and its sent but not yet
 * confirmed steers (design 4.6). Settles the turn at an idle only when no
 * steer is in flight or unconfirmed and an idle came after the last
 * confirmation.
 *
 * @internal
 */
class SteerTurnState {
    gate: "pending" | "open" | "closed" = "pending";
    /** The run that owns this state returned. */
    ended = false;
    /** Steers handed to send() in this run (F-C3: a steered turn is never quieted). */
    sends = 0;
    /** send() calls not yet resolved. */
    inFlight = 0;
    /** Sent steers whose user.message has not been seen: messageId → callback. */
    readonly unconfirmed = new Map<string, (messageId: string) => void>();
    /** user.message ids seen, with their event order (a confirmation can come before send() resolves). */
    readonly seen = new Map<string, number>();
    private order = 0;
    private lastIdleOrder = -1;
    lastConfirmOrder = -1;
    /** Resolves the turn once settlement is allowed (set at the first idle). */
    settle: (() => void) | null = null;

    onUserMessage(messageId: string): void {
        this.order += 1;
        const cb = this.unconfirmed.get(messageId);
        if (cb) {
            this.unconfirmed.delete(messageId);
            this.lastConfirmOrder = this.order;
            cb(messageId);
        } else {
            this.seen.set(messageId, this.order);
        }
        this.trySettle();
    }

    onIdle(): void {
        this.order += 1;
        this.lastIdleOrder = this.order;
    }

    recordSent(messageId: string, onConfirmed: (id: string) => void = () => {}): void {
        const seenAt = this.seen.get(messageId);
        if (seenAt !== undefined) { this.lastConfirmOrder = Math.max(this.lastConfirmOrder, seenAt); onConfirmed(messageId); }
        else this.unconfirmed.set(messageId, onConfirmed);
        this.trySettle();
    }
    isSettled(): boolean { return this.inFlight === 0 && this.unconfirmed.size === 0 && this.lastIdleOrder > this.lastConfirmOrder; }

    trySettle(): void {
        if (!this.settle) return;
        if (!this.isSettled()) return;
        const settle = this.settle;
        this.settle = null;
        settle();
    }
}
