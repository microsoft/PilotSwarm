# Implementation Report: Issue #570 (Option A)

- **Repository:** `microsoft/PilotSwarm`
- **Issue:** `#570` — *A specialist agent started from inside a Workflow cannot run its own Workflows: two options*
- **Owner approval:** `@affandar` (2026-12-20: Option A only; Option B intentionally left out)
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Summary of Changes

Option A lifts the blanket inside-Workflow ban on built-in Workflow tools and removes the `AGENT_HAS_WORKFLOWS` refusal.
Agent steps and their sub-agents can now save, test, start, and control their own Workflows. All enclosing-Workflow, approval, person-write, MCP-route, workspace, title, depth, and budget guards stay intact.

| Area | Change |
|---|---|
| Built-in tool declarations and handlers | `ManagedSession.subAgentToolDefs` and `runTurn` declare and forward `workflow_definition`, `update_workflow`, `read_workflow` (`updateWorkflow: true`), and legacy `spawn_workflow` inside a Workflow, while refusing explicit `workspace` overrides (`WORKFLOW_COMMAND_INVALID`). |
| Inline `runTurn` bridge | `session-proxy.ts` removes `definitionToolsRefused` from `workflowDefinition`, `updateWorkflow`, and `spawnWorkflow`, while preserving `config.workflowInsideWorkflow = true` and `SESSION_TITLE_REFUSED`. |
| System prompt and scheduling hints | `SessionManager` gives inside-Workflow sessions normal Workflow guidance plus `WORKFLOW_INSIDE_LIMITS_GUIDANCE` and `cron`/`cron_at` scheduling hints, while keeping `set_session_workspace` hidden and MCP definition filters active. |
| Write and approval guards | `requireSessionDefinitionsWritable` reads stored lineage first (fail closed), allows self agent/session calls and internal `workflow-spawn` states, and keeps refusing external person writes (`403 WORKFLOW_HUMAN_INPUT_DENIED`). `approvalFromTool` and `readWorkflowFromTool` fail closed on `readWorkflowLineage` and refuse `approval_respond` (`FORBIDDEN`, `mayAnswer: false`) when `agentRoot` is non-null. |
| `AGENT_HAS_WORKFLOWS` lift | `service.ts` makes `requireNoAgentBringsWorkflows` a no-op (kept exported) and removes the throw in `publicationAgentPins`; `agent-package-format.ts` removes `workflow_agent_brings_workflows` and the dead `workflowIrs` map. |
| Continued-visit abort teardown | `endContinuedVisit` in `runtime.ts` calls `cancelDirectChildWorkflows` after `stopTurn` and before `markAgentEndSent` when `end === "cancel"`, with deterministic `workflow-cycle-cancel:<nodeExecutionId>[:sent]` operations. |
| Formal models | Updated `WfContinuedSession.tla`, `WfBranchContinuedSession.tla`, `gen-cases.py`, `cases.json`/`cases.tsv`, `tlc-templates.json`, `README.md`, `SHA256SUMS`, and added `CORRESPONDENCE-issue570.md` plus `TLA+:` annotations in `runtime.ts`. |
| Docs, skills, and prompts | Updated `workflow-sessions.md`, `workflows.md`, `sdk-agents.md`, `building-agent-packages.md`, `workflow-limits/SKILL.md` (7,125 bytes), and `agent-manager.agent.md`. |

---

## Deviations from Initial Specs

- **Round 1 review additions:** Added `WORKFLOW_INSIDE_LIMITS_GUIDANCE` and made store checks fail closed. Added the real `session-proxy` `runTurn` bridge test, updated `workflows.md` and `agent-manager.agent.md`, and added `10` directed `#570` TLC cases.
- **Lineage-first check:** `requireSessionDefinitionsWritable` reads `store.readWorkflowLineage` before checking self-call options so store errors fail closed and existing fixture-order unit tests stay untouched.

---

## Verification and Test Results

All tests ran in a Linux x86_64 builder environment with local PostgreSQL 16 (Node `v24.22.1`, ambient `PG*` and `AZURE_*` variables unset).

| Command | Result | Details |
|---|---|---|
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | PASS | `tsc` build and lint `0` errors; `3,493` indexed files, `0` privacy findings. |
| `bash docs/formal/workflow/continued-session/check-packet.sh` | PASS | `159` cases; `SHA256SUMS` OK. |
| SANY + TLC 2.19 (10 directed `#570` cases + 2 regressions) | PASS | `12/12` matched expectations. Safety and liveness passed (`8,675` to `35,620` states); `3` faults violated; `3` witnesses reached; regressions passed (`4,211,022` and `5,909` states). |
| `npm run test:unit --workspace=pilotswarm-sdk` | PASS | `3,420` passed, `0` failed, `1` skipped (includes `5/5` new `workflow-inside-workflow-tools.test.mjs`). |
| `npm run test:mcp --workspace=pilotswarm` | PASS | All `11` MCP unit suites passed (`0` failures). |
| Targeted local PG16 suites (`14` files) | PASS | `14/14` files, `192/192` tests passed (includes `4/4` new `workflow-inside-workflow-option-a.test.js` and `session-proxy` `runTurn` bridge test). |
| Full local PG16 suite (`./scripts/run-tests.sh`, Gate F1) | PASS (with verified env reruns) | Build, deploy-scripts, mcp-server unit, SDK unit, horizon-store unit (`42/42`), and `packages/app` tests all PASS. SDK vitest: `492/502` files (`5,146/5,186` tests) passed in parallel run; `8/8` rate-limited/timing files passed `100%` (`46/46` tests) when re-run solo on the same head; `2/2` remaining files (`model-selection.test.js`, `model-catalog-truth.test.js`) fail strictly because `claude-sonnet-5` is absent from the local builder's two-model provider catalog (`gpt-5.6-terra`, `gpt-6.1-sol`). |
| `check-spec-style.mjs` on all 4 docs + `CORRESPONDENCE-issue570.md` | PASS | `0` findings across all 5 files. |

### Solo Rerun Evidence for Gate F1 Parallel Failures

| File | Parallel failure cause | Solo rerun on same head |
|---|---|---|
| `test/local/contracts.test.js` | Live model tool-list drift under load | PASS (`16/16`) |
| `test/local/chaos.test.js` | `gpt-5.6-terra` token rate limit | PASS (`5/5`) |
| `test/local/turn-control.test.js` | Live CLI retry timing under load | PASS (`15/15`) |
| `test/local/wait-interrupt.test.js` | Live model timeout under load | PASS (`1/1`) |
| `test/local/token-manager-new-sessions.test.js` | Live model timeout under load | PASS (`1/1`) |
| `test/local/workflow-notice-empty-answer-real-model.test.js` | `gpt-5.6-terra` token rate limit | PASS (`1/1`) |
| `test/local/workflow-session-definitions-real-model.test.js` | Live model turn variance under load | PASS (`1/1`) |
| `test/local/fault-injection-live.test.js` | `gpt-5.6-terra` token rate limit and kill timing | PASS (`6/6`) |
| `test/local/model-selection.test.js` | Test env catalog lacks `claude-sonnet-5` | Environment catalog limit (unchanged from `origin/main`) |
| `test/local/model-catalog-truth.test.js` | Test env catalog lacks `claude-sonnet-5` | Environment catalog limit (unchanged from `origin/main`) |

---

## Review Rounds

| Round | Verdict | Summary and resolution |
|---|---|---|
| Round 1 (`9b2664b58`) | `changes_required` (`5` blockers, `5` important, `4` minor) | Fixed all `14` findings: updated `continued-session` TLA+ models + ran `12` directed TLC cases + added `TLA+:` annotations; completed `What this adds`; added real `session-proxy` `runTurn` bridge test; updated `docs/user-guide/workflows.md` and `agent-manager.agent.md`; added third risk case and restored parent-decides sentence; added `WORKFLOW_INSIDE_LIMITS_GUIDANCE`; disclosed async Start window; made store checks fail closed; updated legacy A1 tests; corrected CMS trigger lifecycle; fixed JSDoc placement, stale comments, dead `workflowIrs`, and skill cap assertion. |
| Round 2 (`18bde4d40`) | `approved` (`0` blockers, `0` important, `4` minor) | Approved. Fixed the two doc-only minor findings (`CORRESPONDENCE-issue570.md` sentence lengths and `continued-session/README.md` case count + `SHA256SUMS`) with zero product code changes. Noted the remaining two minor items under Follow-ups. |

---

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (PG16) | PASS | `./scripts/run-tests.sh` on merged head: build, deploy-scripts, mcp-server, SDK unit (`3,420`), horizon-store unit (`42`), `packages/app` all PASS; SDK vitest `492/502` passed in parallel, `8/8` rate-limited/timing files passed solo (`46/46`), `2/2` multi-model tests require `claude-sonnet-5` absent from builder catalog. |
| F2 — Existing tests | PASS (relaxed `existing-test-edit`) | Verified via `git diff --stat origin/main...HEAD` and `git diff -U0 origin/main...HEAD -- packages/sdk/test/`; only the `10` approved test files have minimal assertion updates. |
| F3 — No workaround | PASS | Clean Option A implementation approved by Round 2 review. |
| F4 — Component TLA+ model | PASS | `WfContinuedSession.tla` and `WfBranchContinuedSession.tla` updated; `12/12` exhaustive directed TLC cases matched expectations; `TLA+:` annotations present on `cancelDirectChildWorkflows` and `endContinuedVisit`. |
| F5 — Independent review | PASS | Cross-family Round 2 review approved (`verdict: "approved"`). |
| F6 — What this adds | PASS | Complete `What this adds` table in `design-spec.md` and PR body (constant, optional param, refusal, 3 extra reads, stored cancel operations, wake events, formal model additions). |
| F7 — No personal email address | PASS | Diff, commit messages, and PR body verified free of personal email addresses; owner named `@affandar`. |

---

## Compatibility

Zero SQL migrations and zero orchestration version bumps.
All existing SDK exports (`WORKFLOW_DEFINITION_TOOLS_REFUSED`, `workflowDefinitionToolsRefused`, `WORKFLOW_INSIDE_GUIDANCE`, `agentBringsWorkflowsRefusal`, `requireNoAgentBringsWorkflows`) remain exported.
Checked with `git diff --stat origin/main...HEAD` and `git diff -U0 origin/main...HEAD -- packages/sdk/test/`.

### Rules Relaxed for This Change

Approved by `@affandar` on 2026-12-20 ("yea lets go with option A, start the issue-to-pr").

| Relaxed rule | Why required | Exact changes | Approval |
|---|---|---|---|
| `documented-limit` | Issue `#570` Option A lifts the built-in inside-Workflow tool ban and `AGENT_HAS_WORKFLOWS`. | Built-in `workflow_definition`, `update_workflow`, and legacy `spawn_workflow` allowed inside a Workflow; `AGENT_HAS_WORKFLOWS` and `workflow_agent_brings_workflows` lifted across docs, skill, and Agent Smith prompt. | `@affandar` (2026-12-20) |
| `existing-test-edit` | Existing tests asserted the old tool omission, inside guidance, A1 `spawn_workflow` refusal, and `AGENT_HAS_WORKFLOWS`. | Minimal edits in the `10` existing test files listed below. | `@affandar` (2026-12-20) |

### Edited Lines in Existing Tests

| File | Changed lines (`origin/main...HEAD`) | Reason |
|---|---|---|
| `packages/sdk/test/local/workflow-a1-refusal.test.js` | `+14/-12` (lines 97-163) | Assert production `spawn_workflow` reaches `WORKFLOW_API_VERSION` inside a Workflow, opt-in legacy callback still refuses, and `subAgentToolDefs` declares `workflow_definition` and `update_workflow`. |
| `packages/sdk/test/local/workflow-context-on-demand.test.js` | `+4/-3` (lines 258-265) | Assert inside-Workflow sessions get normal guidance and `WORKFLOW_SCHEDULING_HINT` on `cron`/`cron_at`. |
| `packages/sdk/test/local/workflow-definitions-step-guard.test.js` | `+1/-1` (line 102) | Pass `kind: "user"` actor on `startSessionWorkflowTest` to verify external person write refusal. |
| `packages/sdk/test/local/workflow-package-definitions.test.js` | `+6/-11` (lines 444-460) | Assert saving and starting a Workflow using `release-watcher` succeeds (`AGENT_HAS_WORKFLOWS` lifted). |
| `packages/sdk/test/local/workflow-session-definitions.test.js` | `+3/-3` (lines 949, 975, 977) | Assert inside-Workflow self-delete returns `DEFINITION_NOT_FOUND` (other session) and `DEFINITION_LOCKED` (package name). |
| `packages/sdk/test/unit/workflow-model-text-variants.test.mjs` | `+6/-6` (lines 71-78, 103-107) | Assert `G-1 (wiring)` and `G-2 (wiring)` emit normal guidance, `update_workflow`, and `read_workflow` recover wording inside a Workflow. |
| `packages/sdk/test/unit/workflow-package-card.test.mjs` | `+1/-2` (lines 317-318) | Assert `validateAgentPackageDir` returns zero errors when a packaged workflow uses an agent declaring `workflows:`. |
| `packages/sdk/test/unit/workflow-person-control.test.mjs` | `+2/-2` (lines 45, 52) | Assert `L1 (wiring)` carries `WORKFLOW_PERSON_CONTROL_GUIDANCE` inside a Workflow. |
| `packages/sdk/test/unit/workflow-session-definitions.test.mjs` | `+4/-2` (lines 137-147) | Assert `subAgentToolDefs({ workflowInsideWorkflow: true })` includes `workflow_definition` and `update_workflow`. |
| `packages/sdk/test/unit/workflow-simplified-a1.test.mjs` | `+13/-11` (lines 39-72) | Assert production `spawn_workflow` default reaches `WORKFLOW_API_VERSION` while opt-in `definitionToolsRefused` still refuses, and `subAgentToolDefs` declares `workflow_definition` and `update_workflow`. |

---

## Changelog Entry

- **Workflows (#570, Option A):** Sessions inside a Workflow can now save, test, start, and control their own Workflows via built-in `workflow_definition` and `update_workflow`. `type: agent` steps can directly invoke packaged agents declaring `workflows:` (`AGENT_HAS_WORKFLOWS` lifted). Enclosing Workflows stay read-only, and approval, person-route, workspace, title, depth (`<= 2`), and 100-child limits remain enforced. Aborted `session: continue` visits cancel active direct child Workflows.

---

## Follow-ups

- **Option B (`request` state starts a recipient session):** Intentionally excluded from this PR per `@affandar`; consider separately if a specialist must outlive its step or sit directly under the top-level parent.
- **Guidance polish (Round 2 minor):** Consider omitting the `"You answer approval for the owner, or ask them."` sentence directly from inside-Workflow guidance instead of appending `WORKFLOW_INSIDE_LIMITS_GUIDANCE`.
- **Historical proposal notes (Round 2 minor):** Optionally annotate historical proposal files (`docs/proposals/workflows/interfaces.md`, `docs/proposals/wf-i2-nested-workflow-access.md`, `docs/proposals/workflows/test-inventory.md`) as superseded by `#570`.
