/**
 * A session in a sandbox whose folder is refused for good, and one in a deployment whose default folders have no home. The first
 * is idle again after the answer. The second starts in an empty folder, because an extra folder needs a working folder.
 */
import "../helpers/tools-sandbox-on.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { createBuiltInWorkspaceProvider } from "../../src/index.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "refused-folder", email: null, displayName: null };
const WORKSPACE = { workspaceRef: "w", revision: "r1", folders: [{ name: "work", sourceRef: "s1", checkoutRef: null, readOnly: false, required: true }], workingDirectory: { folder: "work", relativePath: "" } };

async function withSandbox(body) {
    const env = getEnv(), root = join(env.baseDir, "roots");
    for (const folder of ["task", "shared"]) mkdirSync(join(root, folder), { recursive: true });
    const folders = createBuiltInWorkspaceProvider([{ name: "work", path: root }]);
    const provider = new SupervisedProcessToolsSandboxProvider();
    const own = { workspaceProvider: folders, toolsSandboxProviders: [provider] };
    const [{ profileId }] = await provider.listProfiles();
    await withScriptedModel(env, { respond: () => ({ content: "ok" }), worker: own, client: own }, ({ client, qualifiedModel }) => body({
        client, folders, create: (extra) => client.createSession({ model: qualifiedModel, owner: OWNER, toolsSandbox: { kind: "dedicated", profileId }, ...extra }),
    }));
}

it("a session whose folder is refused for good is idle again after the answer", { timeout: 120_000 }, () => withSandbox(async ({ client, folders, create }) => {
    let answer = { ok: true, workspace: WORKSPACE };
    folders.describeForSandbox = async () => answer;
    const chat = await create({ workspace: { root: "work", folder: "task" } });
    const state = async () => (await client._catalog.getSession(chat.sessionId)).state;
    expect(await chat.sendAndWait("first", 60_000)).toBe("ok");
    await expect.poll(state, { timeout: 10_000 }).toBe("idle");
    answer = { ok: false, code: "WORKSPACE_FORBIDDEN", message: "Your account cannot use this folder.", retryable: false };
    expect(await chat.sendAndWait("hello", 60_000)).toContain("Sandbox workspace refused");
    await expect.poll(state, { timeout: 10_000 }).toBe("idle");
}));

it("without a home in the default folders, a session without a folder starts in an empty folder", { timeout: 120_000 }, () => withSandbox(async ({ folders, create }) => {
    folders.defaultFolders = () => ({ extra: { shared: { root: "work", folder: "shared" } } });
    folders.describeForSandbox = async ({ target }) => ({ ok: true, workspace: target.workspace || target.defaults?.workingFolder || target.defaults?.extra?.length ? WORKSPACE : null });
    expect(await (await create()).sendAndWait("hello", 60_000)).toBe("ok");
}));
