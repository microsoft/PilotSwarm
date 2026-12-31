/**
 * A sandboxed session never runs without the folder that it asked for. Real worker, PostgreSQL and Copilot CLI, with the
 * model scripted. The folders come from plain `workspaceRoots`, which a sandbox cannot use, or the session has no owner.
 */
import "../helpers/tools-sandbox-on.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCatalog } from "../helpers/cms-helpers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { createBuiltInWorkspaceProvider } from "../../src/workspace.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const OWNER = { provider: "test", subject: "folder-owner", email: null, displayName: null };
const FOLDER = { root: "a", folder: "repo-x" };
const UNSUPPORTED = { code: "WORKSPACE_UNSUPPORTED", message: expect.stringContaining("cannot be used in a tool sandbox. Create the session on the Worker") };
const NO_OWNER = { code: "WORKSPACE_FORBIDDEN", message: expect.stringContaining("A session without an owner cannot use folders in a tool sandbox") };

/** One worker with a sandbox provider and plain folders. `clientFolders`: the client knows the folder provider too. */
async function withPlainFolders({ clientFolders = false, describes = false }, fn) {
    const env = getEnv();
    fs.mkdirSync(path.join(env.baseDir, FOLDER.folder), { recursive: true });
    const sandboxes = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: {} });
    const [{ profileId }] = await sandboxes.listProfiles();
    const workspaceProvider = {
        ...createBuiltInWorkspaceProvider([{ name: FOLDER.root, path: env.baseDir }]),
        ...(describes ? { describeForSandbox: async () => ({ ok: true, workspace: null }) } : {}),
    };
    const respond = async () => ({ content: "ran" });
    try {
        await withScriptedModel(env, {
            respond,
            worker: { toolsSandboxProviders: [sandboxes], workspaceProvider },
            client: { toolsSandboxProviders: [sandboxes], ...(clientFolders ? { workspaceProvider } : {}) },
        }, async (context) => {
            const catalog = await createCatalog(env);
            const management = await createManagementClient(env);
            try {
                await fn({ ...context, catalog, management, toolsSandbox: { kind: "dedicated", profileId } });
            } finally {
                await management.stop();
                await catalog.close();
            }
        });
    } finally {
        await sandboxes.shutdownAll();
    }
}
const refusal = (promise) => promise.then(() => null, (error) => ({ code: error.code, message: error.message }));

describe("a sandboxed session never runs without its folder", () => {
    it("the turn is refused before the model is asked, and a change to such a folder too", { timeout: TIMEOUT }, async () => {
        await withPlainFolders({}, async ({ client, model, management, qualifiedModel, toolsSandbox }) => {
            const asked = await client.createSession({ owner: OWNER, model: qualifiedModel, toolsSandbox, workspace: FOLDER });
            const answer = await asked.sendAndWait("write a file", 60_000);
            expect(answer).toContain("cannot be used in a tool sandbox");
            expect(model.sessionRequests("write a file")).toHaveLength(0);

            const plain = await client.createSession({ owner: OWNER, model: qualifiedModel, toolsSandbox });
            expect(await plain.sendAndWait("no folder", 60_000)).toBe("ran");
            expect(await refusal(management.setSessionWorkspace(plain.sessionId, { expectedRevision: 0, workspace: FOLDER }))).toMatchObject(UNSUPPORTED);
        });
    });

    it("the creation is refused when the client knows the folders, by name and by default, and leaves no session", { timeout: TIMEOUT }, async () => {
        await withPlainFolders({ clientFolders: true }, async ({ client, catalog, qualifiedModel, toolsSandbox }) => {
            const create = (options) => client.createSession({ owner: OWNER, model: qualifiedModel, workspace: FOLDER, ...options });
            const sessionId = randomUUID();
            expect(await refusal(create({ sessionId, toolsSandbox }))).toMatchObject(UNSUPPORTED);
            await catalog.setToolsSandboxDefault({ scope: "deployment", selection: toolsSandbox });
            expect(await refusal(create({ sessionId }))).toMatchObject(UNSUPPORTED);
            expect(await catalog.getSession(sessionId)).toBeNull();
            const worker = await create({ sessionId, toolsSandbox: { kind: "null" } });
            expect(await worker.sendAndWait("on the Worker", 60_000)).toBe("ran");
        });
    });

    it("without an owner, a folder is refused at the creation and at a change", { timeout: TIMEOUT }, async () => {
        await withPlainFolders({ describes: true }, async ({ client, catalog, management, qualifiedModel, toolsSandbox }) => {
            const sessionId = randomUUID();
            expect(await refusal(client.createSession({ sessionId, model: qualifiedModel, toolsSandbox, workspace: FOLDER }))).toMatchObject(NO_OWNER);
            expect(await catalog.getSession(sessionId)).toBeNull();
            const plain = await client.createSession({ sessionId, model: qualifiedModel, toolsSandbox });
            expect(await plain.sendAndWait("no folder", 60_000)).toBe("ran");
            expect(await refusal(management.setSessionWorkspace(sessionId, { expectedRevision: 0, workspace: FOLDER }))).toMatchObject(NO_OWNER);
        });
    });
});
