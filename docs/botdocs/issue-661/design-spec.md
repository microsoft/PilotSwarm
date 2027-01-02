# An agent keeps its own platform tools

The grant of a sub-agent or an agent step carries no platform tool. Each agent uses its own `write_artifact`, `read_artifact` and `list_artifacts`, with and without a tool sandbox.

## Background

A grant is the set of tools that a parent hands to a sub-agent or to the agent step of a Workflow.

| Term | Meaning |
|---|---|
| Own list | The tools that a session has by itself: the base list and the list of its agent |
| Checked copy | A granted tool. Each call is compared with the grant |
| Platform tool | A name that `reservedPlatformToolNames()` returns. The list existed before |

A grant took its names out of the own list and gave checked copies back. A session with a sandbox dropped the copies of the three artifact tools.

## Example

Start a session with a Dedicated sandbox. Its agent calls `spawn_agent` without `agent_name`. The sub-agent saves a file.

| Step | Before | With this change |
|---|---|---|
| The grant is made | It names `write_artifact` | It does not name it |
| The sub-agent starts | Its own list loses the name | Its own list keeps the name |
| The sandbox is applied | The checked copy is dropped | There is no copy to drop |
| The sub-agent calls `write_artifact` | "Tool 'write_artifact' does not exist" | **The file is saved** |

## What you can notice

| Case | Before | Now | Where |
|---|---|---|---|
| A sub-agent, or the step of an agent-started Workflow, uses the artifact tools | Missing | Works | Sandbox |
| Order of the tool list | Artifact tools stand among the granted tools | They stand before them | Everywhere |
| A running sub-agent calls an artifact tool after an update changed its parameters | Refused | Uses the new version | Everywhere |
| The step of an agent-started Workflow after an incompatible change | The run pauses | The step goes on | Without a sandbox. In one, the tool was missing |
| Such a step, or the step of a re-run, when the worker has no artifact tools any more | The run pauses | The step starts without them | Everywhere |
| A sub-agent starts a Workflow, and its parent's program had a tool with a platform name | Refused | Works | Everywhere |
| A named sub-agent lists a registered platform tool that is no artifact tool | It loses its deployment tools | It keeps them | Everywhere |
| `delegated` at the start of a Workflow | Names the artifact tools | Does not name them | Everywhere |

## What stays

- Roles, excluded tools and the `tools` limits. The worker must still have an artifact store.
- Scripts keep their grants. An incompatible change of a tool that a script calls still pauses the run.
- Tools of a deployment, a package or an MCP server stay checked copies.
- A step that names a missing tool in `requiredTools` fails, and the error names the tool.
- No migration, no new setting and no new version of the session or Workflow.

## Alternatives

Adding the three names to the sandbox code would repair the sandbox only. The name would still leave the own list, and an update could still refuse the call.

Filtering old grants at each place of use was tried first. Each review found another place. Saved grants are now cleaned where they are read.

## Two points left as they are

| Point | Why |
|---|---|
| A grant that names a platform tool which the parent does not hold is refused | The refusal tells the author that the tool is missing. An existing test requires it |
| The authority check selects a step by the mark in a grant, also outside a visit | The code did this before. No product code passes such a grant |

## Rules relaxed for this change

None. No existing test line changed. One test helper got a new option, `workerOptions`.

## Source references

| PilotSwarm commit | Behavior | Source |
|---|---|---|
| `b3f31aa7f` | A grant takes its names out of the own list | `packages/sdk/src/session-manager.ts:4726` |
| `b3f31aa7f` | The authority check selects a step by its mark | `packages/sdk/src/session-manager.ts:8829` |
| `79ca1324e` | The list of platform names | `packages/sdk/src/reserved-tool-names.ts:142` |
| `79ca1324e` | Saved agent grants are cleaned | `packages/sdk/src/workflow/tool-policy.ts:119` |
