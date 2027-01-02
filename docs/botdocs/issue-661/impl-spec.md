# Keep platform tools out of agent grants

Leave platform names out when a grant is made. Remove them when a saved agent grant is read. Change no place that uses a grant.

## Changes

1. Add `isPlatformToolName` to `reserved-tool-names.ts`. It asks the existing list and adds no name.
2. In `workflow/agent-tools.ts`, leave platform names out of the selected grant and out of the declared tools of a step. Check the selection first, so that an unheld name is still refused.
3. In `workflow/tool-policy.ts`, add `withoutPlatformTools`. Call it from the two functions that turn a saved record into the grant of an agent.
4. In `workflow/tool-changes.ts`, read step grants through the same function. A report then names no platform tool as changed for an agent step.
5. In `session-manager.ts`, let the caller of the authority check say whether it acts for a visit. Compare each caller with its own form, exactly.
6. In the same file, check the `grant` list of a step without a saved grant against the whole record.

## Saved grants

| Saved record | Read by | Form |
|---|---|---|
| Grant of a sub-agent | `readWorkflowToolBinding` | Without platform tools |
| Grant of an agent step | `workflowAgentStepBinding` | Without platform tools |
| Step of a re-run, which has no grant of its own | `workflowAgentStepBinding`, from the record of its Workflow | Without platform tools |
| Record of a whole Workflow | `readWorkflowToolBinding` | As saved |

The cleaning removes the tool, its selection, its source label and the reference to a tool of the parent's program. An inherited permission policy stays.

Keep the record of a whole Workflow as it is. Its scripts call the artifact tools through it. Three checks also compare it with the database row:

| File | Check |
|---|---|
| `packages/sdk/src/cms.ts` | Saving recovered tool labels |
| `packages/sdk/src/workflow/store.ts` | The parent's grant at a readmission |
| `packages/sdk/src/workflow/store.ts` | The Workflow's own grant at a readmission |

## Authority check

| Caller | Must hold |
|---|---|
| Visit of an agent step | The grant of that step, without platform tools |
| Script | The whole record, as saved |
| Sub-agent | Its own grant, as it is read |

## Formal model

No model changes. `WfToolReadmission.tla` covers the pause after a refused call. It does not say which tools can cause it. `CORRESPONDENCE-tools.md` gets one sentence about this.
