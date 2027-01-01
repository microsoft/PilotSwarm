/**
 * Issue #515 regression tests on PostgreSQL: the in-turn path (countBudgetChildren,
 * spawnAgentAdmission, and PgSessionCatalog.createSession childBudget) counts every
 * non-ended sub-agent (including idle, waiting, input_required, error, pending, running)
 * plus active Workflows against the shared 100-child cap.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import {
    childBudgetWords,
    spawnAgentAdmission,
    WORKFLOW_CHILD_BUDGET_MAX,
} from "../../src/child-budget.ts";
import {
    saveSessionWorkflowDefinition,
    startSessionWorkflowDefinition,
} from "../../src/workflow/session-definitions.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const OWNER = { provider: "test", subject: "issue-515-child-budget" };
const ENGINE = { kind: "system", name: "issue-515-test" };
const YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: waiter, version: "1.0.0" }
initial: hold
states:
  hold: { type: wait, seconds: 600, transition: { next: { elapsed: done } } }
  done: { type: terminal, outcome: succeeded }
`;

async function createChildInState(h, parentSessionId, state, extra = {}) {
    const id = randomUUID();
    await h.catalog.createSession(id, { parentSessionId, owner: OWNER, ...extra });
    await h.q("UPDATE SCHEMA.sessions SET state = $2 WHERE session_id = $1", [id, state]);
    return id;
}

describe("Issue #515: in-turn child budget counts every non-ended child up to 100", () => {
    it("counts 100 idle children, refuses spawnAgentAdmission and atomic createSession, and leaves no row", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const parent = randomUUID();
            await h.catalog.createSession(parent, { owner: OWNER, ...rootBinding() });
            for (let i = 0; i < 100; i += 1) {
                await createChildInState(h, parent, "idle");
            }

            expect(WORKFLOW_CHILD_BUDGET_MAX).toBe(100);
            expect(await h.catalog.countBudgetChildren(parent)).toBe(100);

            const admission = await spawnAgentAdmission({
                parentSessionId: parent,
                max: WORKFLOW_CHILD_BUDGET_MAX,
                countBudgetChildren: (id) => h.catalog.countBudgetChildren(id),
                directChildren: async () => { throw new Error("catalog path must not call directChildren"); },
            });
            expect(admission.count).toBe(100);
            expect(admission.refusal).toBe(`[SYSTEM: spawn_agent failed — ${childBudgetWords(100, 100)}]`);

            const blockedChild = randomUUID();
            await expect(
                h.catalog.createSession(blockedChild, {
                    parentSessionId: parent,
                    owner: OWNER,
                    childBudget: { max: WORKFLOW_CHILD_BUDGET_MAX },
                }),
            ).rejects.toMatchObject({
                code: "CHILD_LIMIT",
                message: childBudgetWords(100, 100),
            });
            expect(await h.catalog.getSession(blockedChild)).toBeNull();
        } finally {
            await h.stop();
        }
    });

    it("counts all 6 non-ended states and excludes completed, cancelled, failed, system, service, and soft-deleted rows", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const parent = randomUUID();
            await h.catalog.createSession(parent, { owner: OWNER, ...rootBinding() });

            for (const state of ["pending", "running", "waiting", "idle", "input_required", "error"]) {
                await createChildInState(h, parent, state);
            }
            for (const ended of ["completed", "cancelled", "failed"]) {
                await createChildInState(h, parent, ended);
            }
            await createChildInState(h, parent, "idle", { isSystem: true });
            const service = await createChildInState(h, parent, "idle");
            await h.catalog.markSessionService(service, "workflow-test", null);
            const deleted = await createChildInState(h, parent, "idle");
            await h.catalog.softDeleteSession(deleted);

            expect(await h.catalog.countBudgetChildren(parent)).toBe(6);
        } finally {
            await h.stop();
        }
    });

    it("refuses a parent already over 100 without touching existing children and admits again once below 100", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const parent = randomUUID();
            await h.catalog.createSession(parent, { owner: OWNER, ...rootBinding() });
            const children = [];
            for (let i = 0; i < 105; i += 1) {
                children.push(await createChildInState(h, parent, "idle"));
            }

            expect(await h.catalog.countBudgetChildren(parent)).toBe(105);
            const refused = await spawnAgentAdmission({
                parentSessionId: parent,
                max: WORKFLOW_CHILD_BUDGET_MAX,
                countBudgetChildren: (id) => h.catalog.countBudgetChildren(id),
                directChildren: async () => [],
            });
            expect(refused.count).toBe(105);
            expect(refused.refusal).toContain("already has 105 sub-agents and active Workflows that have not ended, idle ones included (max 100)");

            // Close 6 idle children -> 99 non-ended children -> next spawn succeeds.
            for (const id of children.slice(0, 6)) {
                await h.q("UPDATE SCHEMA.sessions SET state = 'completed' WHERE session_id = $1", [id]);
            }
            expect(await h.catalog.countBudgetChildren(parent)).toBe(99);

            const admitted = randomUUID();
            await h.catalog.createSession(admitted, {
                parentSessionId: parent,
                owner: OWNER,
                childBudget: { max: WORKFLOW_CHILD_BUDGET_MAX },
            });
            expect(await h.catalog.getSession(admitted)).not.toBeNull();
            expect(await h.catalog.countBudgetChildren(parent)).toBe(100);
        } finally {
            await h.stop();
        }
    });

    it("counts idle sub-agents and active Workflows together against the shared 100 cap", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const host = {
                catalog: h.catalog,
                store: h.store,
                duroxideClient: {
                    startOrchestrationVersioned: async () => {},
                    getStatus: async () => ({ status: "Running" }),
                    enqueueEvent: async () => {},
                },
            };
            const parent = randomUUID();
            await h.catalog.createSession(parent, { owner: OWNER, ...rootBinding() });
            const defId = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                name: "waiter",
                yaml: YAML,
                expected: null,
                actor: { kind: "session", sessionId: parent },
                operationId: "save-1",
                by: "session",
            })).receipt.definitionId;

            const idleIds = [];
            for (let i = 0; i < 98; i += 1) {
                idleIds.push(await createChildInState(h, parent, "idle"));
            }
            await startSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                definition: { definitionId: defId },
                inputs: {},
                actor: ENGINE,
                operationId: "wf-1",
            });
            await startSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                definition: { definitionId: defId },
                inputs: {},
                actor: ENGINE,
                operationId: "wf-2",
            });

            expect(await h.catalog.countBudgetChildren(parent)).toBe(100);
            await expect(
                startSessionWorkflowDefinition(host, {
                    ownerSessionId: parent,
                    definition: { definitionId: defId },
                    inputs: {},
                    actor: ENGINE,
                    operationId: "wf-3",
                }),
            ).rejects.toMatchObject({ code: "CHILD_LIMIT" });

            // Ending one idle sub-agent frees a slot for the next Workflow.
            await h.q("UPDATE SCHEMA.sessions SET state = 'completed' WHERE session_id = $1", [idleIds[0]]);
            expect(await h.catalog.countBudgetChildren(parent)).toBe(99);
            const wf3 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                definition: { definitionId: defId },
                inputs: {},
                actor: ENGINE,
                operationId: "wf-3",
            });
            expect(wf3.revision).toBe(1);
            expect(await h.catalog.countBudgetChildren(parent)).toBe(100);
        } finally {
            await h.stop();
        }
    });
});
