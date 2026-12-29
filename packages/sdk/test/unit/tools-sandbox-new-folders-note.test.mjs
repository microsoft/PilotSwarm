import assert from "node:assert/strict";
import { test } from "node:test";
import { SANDBOX_NEW_FOLDERS_NOTE, formatManagedFoldersHint, withManagedBuiltInToolHint, withWorkspaceChangeDeny } from "../../dist/session-manager.js";

const linuxOnly = process.platform !== "linux" && "sandbox folders need Linux";

test("the agent reads both where it can write and what ends when it changes the folders", { skip: linuxOnly }, () => {
    const folders = formatManagedFoldersHint([{ name: "home", readOnly: true, writableSubfolder: ".sandbox/aks" }], { home: "/home/users/dave" });
    const { content } = withManagedBuiltInToolHint({ mode: "append", content: "Base." }, ["bash"], null, { sandboxOs: "linux", folders, newFolders: SANDBOX_NEW_FOLDERS_NOTE });
    assert.match(content, /you can write only in \/home\/users\/dave\/\.sandbox\/aks\./);
    assert.equal(content.split(folders).length, 2);
    assert.equal(content.split(SANDBOX_NEW_FOLDERS_NOTE).length, 2);
});

test("a call that changes only extra folders holds the calls after it back in a sandbox, and nowhere else", async () => {
    for (const extraFoldersToo of [true, false]) {
        let asked = 0;
        const hooks = withWorkspaceChangeDeny(undefined, { state: () => "none", noteRequested: () => { asked += 1; }, extraFoldersToo });
        await hooks.onPreToolUse({ toolName: "set_session_workspace", toolArgs: { extra: { logs: { root: "shared" } } } }, {});
        assert.equal(asked, extraFoldersToo ? 1 : 0);
    }
});
