---
name: workflow-tools
description: Workflow tool arguments, revision tests, package definitions and actionable refusals.
---

# Workflow tools

Parse `read_artifact` JSON; use byte `offset: nextOffset` until `eof`.
EOF: `nextOffset: null`; `truncated` may stay true.

## workflow_definition

This session's definitions use the YAML's `metadata.name`:
every save is a new revision, and a Workflow runs the revision it started with.

| Operation | Arguments | Result |
|---|---|---|
| `list` | `include_deleted?` | Definitions with revisions and Workflows (`number` = Portal #). `canStart` lists visible package definitions, suggestions first. |
| `read` | `name` or `definition_id`, `revision?` (default newest) | Same summaries (`errorCount`, `lastTest` when tested), plus YAML and diagnostics. |
| `save` | `name`, `yaml`; to change one, `definition_id` and `expected_revision` | The next revision, with its errors. |
| `start` | `name` or `definition_id`, `revision?` (default the newest valid), `inputs`, `vars?`, `workspace?`, `notify_on_completion?` (default true), `agent_models?`, `decision_models?`, `update?`, `key?` | A new Workflow from that revision, or the original one for a repeated key. |
| `delete` | `name` or `definition_id`, `operation_id?` | Delete an own def (refused for package defs, active runs, or active `spawn` refs). |
| `test` | `name` or `definition_id`, `revision?`, `inputs`, `vars?`, `fixtures`, `agent_models?`, `decision_models?`, `expect?`, `test_id?` | A test report. |
| `card` | `name` (`<package>/<name>`) | A package definition's interface card. |

### Save

- Each script is parsed as a Node ES module without executing it. Syntax
  errors (for example, a top-level `return`) are errors on the saved
  revision (`WORKFLOW_SCRIPT_SYNTAX`); that revision cannot start.
  Source nested too deeply to analyze gets `WORKFLOW_SCRIPT_UNCHECKED`.
- Recognizable `Promise.all` or `Promise.allSettled` combinations with
  `callTool` produce `WORKFLOW_TOOLS_CONCURRENT` warnings. Await tool
  calls one at a time (`for...of` for a list). Runtime refuses overlapping
  calls, also indirect ones that Save cannot see, with the same guidance.
- Save/read answers include `warnings` and `errors`. Save warns when a
  literal `callTool("name", ...)` needs a tool the session cannot hand to
  the run, or says it was not checked (no grant at Save); saving does not
  freeze the grant.
- A save based on an older revision is refused (`REVISION_STALE`): someone
  (the person, in the Workflow tab) saved since. Read again and redo your
  change on the newest revision.
- A revision with errors is saved and comes back with them; it cannot start.
  Fix the YAML and save again on that revision (its `expected_revision`).
  Never save under another name to get past an error, or to change or rerun
  a definition: a new name makes a new definition.
- When the person saves a revision in the Workflow tab, your next turn
  starts with a note saying so: read the definition before you change it.
- `metadata.version` is a label you may raise; revisions order the history.

### Start

- Select the checkout first. At Start, omit `workspace` to pin the record and
  defaults; an object selects that record plus defaults; `null` keeps defaults
  without a record; `"none"` keeps neither. Every node shares it; one writer;
  nodes cannot change it. Real-agent tests use `"none"`.
- Start checks literal `callTool("name", ...)` names against the grant it
  captures. Missing/excluded/ambiguous tools refuse Start
  (`WORKFLOW_TOOLS_UNAVAILABLE`); attach or enable them first.
- Dynamic/indirect `callTool` names are unchecked at Start (Start warns);
  every actual call is checked at run time.
- Scripts may call `draw_canvas`, `update_canvas`, `show_canvas`, `read_canvas`
  and `canvas_kv`, not `publish_canvas_app` or `find_canvas_app`. Pass
  `session_id: "parent"` (or an ancestor): a Workflow has no canvas. `slot` is
  1-10 (default 1); for example `callTool("draw_canvas", { session_id:
  "parent", slot: 7, html })`, while an omitted `slot` ticks 1.
- Results are objects for JSON objects, otherwise text; a caught `canvas_kv`
  error begins with `CONFLICT: ...`. Script ticks to one slot wait 100 ms; an
  early agent tick is refused. Agent steps use `session_id: "parent"`. Load
  `html-visuals` for buttons, person input or several writers.
- Each start makes another Workflow, and many Workflows of one definition
  may run at once. To run it again ("another one", "run it again"), call
  `start` again without a key, or with a new key: a second Workflow never
  needs the first stopped.
- `key` (optional): 1-128 valid Unicode characters, nonblank/no NUL, exact and
  session-scoped. Reuse it after a restart for the original `workflowId`,
  `runId`, revision, grant, tools, workspace and `replayed: true`, even after a
  newer save or run end. The same key with another definition/revision, inputs,
  vars, completion notice, workspace or models refuses `OPERATION_CONFLICT`.
  A deliberate rerun needs a new key; no key makes a new attempt. A repeat
  keeps package pins; it does not make script effects idempotent.
- To run a change, start the new revision and tell the person it is a new
  Workflow of that revision, not an update of the running one.
  The old Workflow runs until it is stopped: ask the person whether to stop it.
- Re-run from a step (rerun_from, rerun_plan): call load_skill with name workflow-rerun.
- `notify_on_completion`: true when you must handle the result; false when
  the person only needs to look at the Workflow.
- Decision gate: Save/Start require an eligible Cluster Decision Default; overrides cannot bypass it (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`).
- `agent_models`: exact Agent ids to `{ model, reasoning_effort?, context_tier? }` from the owner's `list_available_models`; omit for normal session inheritance. The compatibility map may carry a Decision id, with only `{ model }`.
- `decision_models`: exact Decision ids to `{ model }` from `workflows.decision.models`; no Agent ids or reasoning/context. It may combine with `agent_models` only for disjoint ids. Start merges and validates one map; no chat fallback.
- Run again reuses the prior map when both inputs are omitted. Either input, including `{}`, clears only its part; unoverridden Decisions use the current default. Keyed replay keeps the admitted map.

### Package definitions

A package's definition is named `<package>/<name>` (such as
`release-tools/release-watch`): you start it, you never save it
(`DEFINITION_LOCKED`). `list` shows the ones you may start under
`canStart`. One your owner cannot see is refused
(`PACKAGE_WORKFLOW_NOT_FOUND`). Read its `card` first (purpose, input example,
endings, requests and messages), ask the person for any input you lack, then start by
`<package>/<name>`. `update: true`
starts the package's newer version when `list` shows `newerVersion`.

### Test a revision

Test only on request (e.g. "test it before you start it") or before package
publication. `start` needs no test. `test` runs the revision to its end in a
hidden test, not a Workflow. Scripts run for real (files, network); waits pass
at once. Tool, agent, Decision, send, request and approval calls take prepared
answers from `fixtures`; an unanswered call fails the test and is named.

A fixture is `{ operation?, tool?, state?, arguments?, visit?, call?, response:
{ kind, value } }`:

- `operation`: `tool.call` (default; names `tool`), `decision`, `agent`,
  `send`, `request`, `approval`, `spawn` or `receive` (the others name `state`).
- `arguments` matches exact call arguments or state input. Omit it to match
  any input for that tool/state; `receive` forbids it.
- `visit: n` selects only the n-th visit of the state (or tool call's script)
  in its branch/item, starting at 1. With equally specific `arguments`, it
  wins over an unbounded fixture. Use one answer per loop round.
- For a script's `tool.call`, optional `state` names the script state
  (1 to 256 characters). Optional `call: n` selects its n-th admitted tool
  call in that visit (1 to 100), across all tools, not just matching calls.
  Calls rejected before interception do not count. A new visit or parallel
  branch starts at 1; replay uses the same numbers. These selectors do not
  apply to real-agent tool calls. Omit either selector to match any;
  `call: null` also means any. Fixtures are reusable, never consumed.
- Priority is exact arguments + visit, exact arguments, visit, then neither.
  Within each tier, a script-state selector wins, then a call selector;
  remaining ties use list order. A mismatched selector never answers.
- `receive`: put the message in `response.value` (no `arguments`; for a
  multi-contract receive, `{ contract, payload }` naming a listed contract).
  Delivered before the wait passes; without one it elapses (or fails without `wait`).
- `kind: success`: use the tool result, agent `{ outcome, output }`, request
  `{ response }` or `{ decline: { reason } }`, any send value, or a receive
  message per its contract schema. Approval uses
  `{ decision: "approved" | "rejected", reason? }`. Rejection needs a nonblank
  reason of at most 2,000 characters.
- `decision` success takes the raw provider body as `response.value`
  (`{ answers: { decision: ... }, usage? }`, with probabilities), not semantic
  output. It runs `normalizeDecisionResponse` then `applyDecisionPolicy` as
  in a live run. Admission requires the current eligible Cluster Decision
  Default; eligible `decision_models` or compatible legacy Decision
  `agent_models` entries override only their node. Model entries for Agent
  nodes are refused. No live provider call, provider budget charge, or
  inference. No fallback: an unavailable/stale default refuses the test. A
  missing or mismatched fixture leaves the call unanswered.
- Test sends return `{ mocked: true, interceptionId, recipientSessionId,
  contract, value }`; default receipt fields (`${input.exchangeId ?? null}`).
- `kind: error` takes `{ code, message }` (a runtime code such as
  `execution_failed`), or `kind: cancel`; a receive takes only success.

```yaml
- { operation: agent, state: classify, response: { kind: success, value: { outcome: bug, output: { label: "bug" } } } }
- { operation: request, state: approve, response: { kind: success, value: { response: { approved: true } } } }
- { operation: approval, state: consent, response: { kind: success, value: { decision: approved } } }
- { operation: receive, state: await_event, visit: 2, response: { kind: success, value: { buildId: 7, state: succeeded } } }
- { tool: post_status, arguments: { text: done }, response: { kind: success, value: "posted" } }
- { tool: read_job, state: prepare, call: 1, response: { kind: success, value: null } }
- { tool: read_job, state: prepare, call: 2, response: { kind: success, value: { ready: true } } }
```

A fixture can answer a script tool the session lacks without calling it;
the report lists it in `needsToolAtRunTime` because a live run needs it.
Without a fixture that call fails as in a run. Control tools such as
`spawn_agent` are always refused. Canvas uses fixtures and draws nothing.

`expect` names a terminal state id or outcome (`succeeded`, `blocked`,
`failed`, `cancelled`); default `succeeded`. An invalid `expect` is refused
before start. The test passes only at its expected end with nothing unanswered
or refused.

A malformed Decision `success` decides `invalid_output`; other invalid answers
fail with the needed shape. The report gives `path`
(each step's `visit`, outcome and output; `enteredBy`: prior step and route;
`branch`: named branch or `item N` of a For each; `input`: preview),
first error, `answeredCalls`, `needsToolAtRunTime` and time used.
For `unanswered`, add the exact `fixture` from the report, replacing its
`<...>` value. Report what failed. Fix the definition or fixtures, save, and
retest only if asked. Say only what you fixed, saved or ran. The report is
the answer; no later notification. If still running, read again by `test_id`.

## update_workflow

`workflow_id`, `operation`, `operation_id` (new for each change; a
retry reuses it) and the operation's arguments. It controls a Workflow's
run; to change or start a definition, use `workflow_definition`.

| Operation | Arguments | Effect |
|---|---|---|
| `set_vars` | `set?`, `delete?`, `expected_kv_revision`, `run_id?` | One atomic KV change. |
| `pause`, `resume`, `cancel` | `reason?`, `run_id?` | Run control. |
| `stop` | `reason?`, `grace_seconds?` (0 to 3,600, default 60), `run_id?` | Admits nothing new; admitted work settles; ends `stopped`. |
| `recover` | `run_id?` | Ends or starts a run that `read_workflow` shows as `needsRecovery`. |
| `approval_respond` | `run_id`, `approval_id`, `context_sha256`, `decision` (`approved`/`rejected`), `reason?` (to reject) | As the owner; first answer wins. |

- `set_vars`: `set` (`{ key: JSON value }`) and `delete` (keys) make one
  atomic change (`null` is a value). A later step reads them as
  `context.kv` or `${kv.key}`; a running step keeps its values.
- `pause`: no new step starts; started work finishes and keeps its
  result. `cancel`: a run that has not begun ends at once; otherwise
  `read_workflow` shows when it ends.
- `recover`: a run whose controller stopped without ending it fails
  (`controller_ended`; its parent is told); a run accepted but never
  started starts; otherwise nothing changes.
- A repeated `operation_id` returns its first receipt; reusing it for
  another request is refused. A receipt shows the run when accepted;
  `read_workflow` shows it now.

## read_workflow

`workflow_id`, `run_id?` (default live), `include_yaml?`, `limit?`, `cursor?`,
`execution_id?`. Shows `number` (Portal #), graph, runs (`createdAt`,
`finishedAt`), steps (`agent.childSessionId`, `agentModel` per visit),
KV, stop, branches and approvals (`mayAnswer`). It is how you follow a run (`workflow-authoring`,
Follow a run): use it, not `list_sessions`, for a workflow's status.

Each section of a run (step executions, inbox, outbox) holds its newest
rows, oldest first; open rows are listed apart however old. `limit` sets
rows per page (default 200 executions, 50 inputs, 50 messages);
pass a section's `run.pages` `nextCursor` as `cursor` for older rows. Separate reads, each alone: `execution_id` (with
`run_id`: one step execution's whole input and output or error), `kv_revision`
(variables at that revision and masked `kv.change` (`by`, `at`) if recorded;
`kv_key`: one value),
`agent_versions` (the agent versions publishing would lock now),
`definition_revision` (one revision's YAML, hash and diagnostics) and
`step_input` (`{ state, input? }`: an agent step's input fields and where
each comes from; with `input`, the draft's YAML with only those inputs
changed). A paused run shows `pausedFrom` and `pauseSettled`. A
delivered message was accepted, not necessarily read.

## send_workflow_input

`workflow_id`, `contract` (`Name@version`, a message type a receive state
accepts), `payload` (valid for its schema), `correlation?` (equal to the
receive's `correlate` values), `run_id?` (default live run),
`ttl_seconds?` (1 to 86,400, the default), `operation_id`. The input is
saved once per `operation_id`. A receive state that waits takes it now;
otherwise it stays, in order, until a receive state takes it or its time
passes, even if a receive elapsed first. You may send to the Workflows you
created, and to your user's when your session is that user's; a receive may
require a sender. Receipt: `messageId`, `requestSha256`, `payloadSha256`, `acceptedAt`,
`expiresAt`, `claimedBy`.

## respond_session_request

`request_id`, `operation_id`, and `response` or `decline: { reason }` (1 to
2,000 characters). Answer once, before the deadline; reply text is not an
answer. Refusals: `REQUEST_NOT_FOUND`, `REQUEST_EXPIRED`, `REQUEST_CLOSED`,
`RESPONSE_CONFLICT` (another answer came first), `OPERATION_CONFLICT`,
`RESPONSE_INVALID` and `OPERATION_LIMIT`.

## complete_workflow_node

An agent state's child finishes its state with it: `operation_id`, and
`outcome` with `output`, or `error: { code: needs_input or
execution_failed, message, details? }`.

Named steps enforce `initialRequiredTool` on their first turn, also in
Workflows started before the upgrade. Later visits do not repeat it.
Start refuses when `tools` excludes it; runtime names the tool.

`requiredTools` lists 1-16 distinct exact offered names, such as
`notes-read_note` for MCP, inside the state's `tools` ceiling. Before an
outcome, the step's own session must call each once per visit. An errored
call counts; prose and sub-agent calls do not.
Early completion is `REQUIRED_TOOLS_NOT_CALLED`; call the
missing tools; complete with a new `operation_id`. Shared correction budget:
three invalid completions, then `invalid_output`. Errors `needs_input` and
`execution_failed` are not gated. A certain miss warns at Save, refuses Start;
unknown offerings warn `WORKFLOW_TOOLS_UNCHECKED`. Unavailable required tools fail the visit.

### Tool composition

`grant` adds tools held by the parent; `tools` is only a ceiling over the
agent and its subtree. A named step defaults to `grant: none`, an inline
step to `grant: all`. A list accepts exact tool names, `package:<name>` or
`mcp:<server>`. Unheld selector: Start refuses with state/entry.
`{ grant: ['package:notes'], tools: [notes-read_note] }`.
Role/declared tools stay, including other visible packages; ambiguous names
refuse. Own tools win collisions. A server's `allowedAgents` applies
per child, without removing other source exports. `tools: none` offers no
capability tools. Workflow controls and canvas tools are not granted (a
step has its own canvas tools).

Start has no `grant` argument: it captures the starter's effective tools,
not only its `use_package` selections. `use_package` stays parent-only.
New Starts freeze each step's tools and package revisions. Later
selection changes or republishing do not replace the pins.
Pre-upgrade Starts gain no composition grant. Existing selection bindings
use named-none/inline-all; named steps lose formerly inherited parent package tools.
Calls recheck live access; lost packages stop only their tools. Other packages keep their tools. Put required tools in `requiredTools`.

`spawn_agent` accepts `grant` and `tools`: named default `none`; unnamed
baseline plus `all`. `grant: none` removes no baseline tools; the inherited ceiling still
applies. Grants never bypass MCP `allowedAgents` and are pinned at creation.
Ownerless/system: legacy baseline, grants no package/MCP authority;
explicit grant lists refuse: no owner. `grant: none` and `tools` work.
Deprecated `tool_names` keeps its 0.8.11 meaning and adds no grant. Never
combine `tool_names` with `grant` or `tools`: the call refuses before spawn.
The inherited ceiling limits `tool_names` too.

Start/read include `delegated` (`workflow.tools_delegated`, `workflow.agent_tool_called`).

## child_workflows

Workflow scripts (`callTool("child_workflows", ...)`) and direct agent steps only; `WORKFLOW_NOT_FOUND` outside own children. Ops: `list` (`status`: `active`|`ended`|`all`, `definition?`, `limit` 1-100, `cursor`), `read` (`workflow_id`, `full_output?`: whole output, also of a cleaned-up child), `stop` (`workflow_id`, `operation_id`, `grace_seconds?`, `reason?`), `cancel` (`workflow_id`, `operation_id`, `reason?`).

## Refusals you can fix

| Code | Meaning |
|---|---|
| `DEFINITION_INVALID` | The revision has compile errors; read `diagnostics`. |
| `DEFINITION_IN_USE` | An active Workflow runs it or a `spawn` state names it. Never stop/cancel on your own; ask first or wait. |
| `WORKFLOW_TOOLS_UNAVAILABLE` | A literal script call needs a tool the captured grant lacks. Read the named state/tool; attach the missing tool. Nothing started. |
| `REVISION_STALE` | Another save won. Read the newest revision and redo your change. |
| `SEMVER_IMMUTABLE`, `DEFINITION_IMMUTABLE` | A Workflow keeps its revision; it never changes. Save a new revision with `workflow_definition`, then start it. |
| `OPERATION_CONFLICT` | The `operation_id` belongs to another request. |
| `LIVE_RUN_EXISTS` | This Workflow already has its live run. To run the definition again, `start` it again: each start is a new Workflow. |
| `WORKFLOW_YAML_TOO_LARGE`, `REVISION_LIMIT` | YAML exceeds 256 KiB or the definition has 1,000 revisions. Nothing saved. |
| `KV_REVISION_CONFLICT` | Read `kvRevision` again. |
| `WORKFLOW_INPUT_INVALID`, `INPUT_INVALID` | Inputs or a payload do not match the schema; read the field errors. |
| `WORKFLOW_STORE_UNAVAILABLE` | The store cannot be reached or has no room now; try once more, then report the error as given. |
| `WORKFLOW_PARENT_CONTEXT_UNAVAILABLE` | The script tool grant could not be handed over; nothing started. Retry Start once, then tell the person. |
| `AGENT_UNAVAILABLE` | Publication could not pin a named agent. |
| `CONTRACT_MISMATCH` | The state is not exactly its agent's workflow interface; read `problems`. |
| `FORBIDDEN`, `WORKFLOW_NOT_FOUND` | `update_workflow` and `read_workflow` take this session's Workflows and their child Workflows, at any depth; an agent step only reads its own. A person changes theirs in the Workflow tab. |
