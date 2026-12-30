---
name: tools-sandbox-cleanup
description: Release ToolsSandbox compute and workspaces that the catalog queued.
whenToUse: Internal locked system Workflow owned by the Sandbox Manager. Never started directly by users or other agents.
outcomes:
  retired: A newer SDK version raised the version floor and retired this Cleanup run.
output: Sanitized pass summary counts and ages recorded in the system workflow control row.
effects: Runs the pass state in-process inside the SDK cleanup handler on the Worker taking the activity; releases queued ToolsSandbox compute and workspaces.
---
Locked system Workflow owned by the Sandbox Manager (`sandbox-manager`).

Only the Sandbox Manager starts or repairs the Cleanup run, through `tools_sandbox_cleanup_ensure`. The run itself needs no AI model. Portal admins may pause, resume, stop, or cancel the run.
