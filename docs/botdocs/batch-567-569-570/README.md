# Combined Session Batch — Issues #567, #569, and #570

**Status:** Ready for review · **Repo:** `microsoft/PilotSwarm` · **Base:** `origin/main` at `187f4d3b3fbd0814ade008b40dda1f96ac6ef969`

This pull request combines three reviewed changes from one engineering session into a single branch (`#568`, `#571`, and `#572`). Each issue keeps its own commits, tests, and four specification documents under `docs/botdocs/issue-<n>/`. No database migrations or orchestration version changes are included.

---

## 1. Included Issues and Intermediate Pull Requests

| Issue | Intermediate PR | Problem for the User or Caller | What the Fix Does | Documents |
|---|---|---|---|---|
| Fixes #567 | #568 | On mobile Safari, opening or closing the keyboard could leave a floating blinking cursor and a black gap at the bottom. | Clamps negative visual-viewport pan offsets, folds the mobile status strip before paint during keyboard takeover, and resyncs composer caret position. | [design](../issue-567/design-spec.md) · [impl](../issue-567/impl-spec.md) · [test](../issue-567/test-spec.md) · [report](../issue-567/implementation-report.md) |
| Fixes #569 | #571 | A session that loaded or preloaded a skill had no directory path to open reference guides, templates, or helper scripts inside that skill folder. | Appends the skill folder path to `load_skill` (by name and `cap1.` ref) and preloaded `skills:` prompts when supporting files exist and disk tools are permitted. | [design](../issue-569/design-spec.md) · [impl](../issue-569/impl-spec.md) · [test](../issue-569/test-spec.md) · [report](../issue-569/implementation-report.md) |
| Fixes #570 | #572 | A specialist agent started inside a Workflow lost `workflow_definition` and `update_workflow` (`WORKFLOW_DEFINITION_TOOLS_REFUSED`), and steps rejected agents declaring `workflows:` (`AGENT_HAS_WORKFLOWS`). | Opens built-in Workflow tools inside Workflows on self-owned definitions and child Workflows (Option A), lifts `AGENT_HAS_WORKFLOWS`, and cancels child Workflows on aborted continued visits. | [design](../issue-570/design-spec.md) · [impl](../issue-570/impl-spec.md) · [test](../issue-570/test-spec.md) · [report](../issue-570/implementation-report.md) |

---

## 2. Optional Scope Left Out

| Issue | Omitted Alternative | Reason |
|---|---|---|
| #569 | Optional `file` argument on `load_skill` | Issue #569 allowed either omitting the folder line for disk-restricted sessions or adding `file` to `load_skill`. Omitting the folder line preserves the existing `load_skill` parameter schema and avoids an indirect file-read channel when disk tools are excluded. |
| #570 | Option B (`request` state starts a new recipient session outside the Workflow) | Per @affandar's 2026-12-20 decision, this batch implements Option A only. `request` states continue to address existing sessions. |

---

## 3. Compatibility and Rules Relaxed

- **Database migrations:** None.
- **Orchestration versions:** None (session orchestration stays `1.0.88`; Workflow controller stays `1.3.0`).
- **Excluded pull requests:** None.

| Issue | Relaxed Rule | Why Required | Exact Files Touched | Approval |
|---|---|---|---|---|
| #570 | `documented-limit` | Option A lifts the documented built-in inside-Workflow definition-tool ban and `AGENT_HAS_WORKFLOWS`. | `docs/developer/building/workflow-sessions.md`, `docs/user-guide/workflows.md`, `docs/developer/building/sdk-agents.md`, `docs/building-agent-packages.md`, `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md`, `agent-packages/agent-manager/agents/agent-manager.agent.md` | @affandar (2026-12-20) |
| #570 | `existing-test-edit` | Ten existing tests asserted the lifted built-in inside-Workflow tool ban, inside-Workflow guidance stub, or `AGENT_HAS_WORKFLOWS` refusal. | `workflow-simplified-a1.test.mjs`, `workflow-a1-refusal.test.js`, `workflow-session-definitions.test.mjs`, `workflow-model-text-variants.test.mjs`, `workflow-person-control.test.mjs`, `workflow-context-on-demand.test.js`, `workflow-package-definitions.test.js`, `workflow-package-card.test.mjs`, `workflow-definitions-step-guard.test.js`, `workflow-session-definitions.test.js` | @affandar (2026-12-20) |
