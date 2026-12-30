/**
 * RS-1 / D4-M1 replay-safety golden guard for `packages/sdk/src/workspace-check.ts`.
 *
 * Every frozen orchestration version (`orchestration_1_0_82` .. `1_0_87`) and the
 * live orchestration (`orchestration/`) import `validateWorkspaceText`,
 * `sameWorkspace`, `sameWorkingFolder`, and `workingFolderOf` from the shared
 * `../workspace-check.js` module. Changing their acceptance, normalization, or
 * error codes alters deterministic replay of already-recorded histories.
 *
 * Expected outputs in this file were recorded verbatim from `main`
 * (`a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce`). Any behavioural drift in these
 * functions breaks this test immediately (e.g., it fails RED at `0f98ea594`,
 * where `git-objects-*` was mistakenly rejected inside `checkExtraMap` and
 * `checkDefaultFolder`).
 *
 * Run: node --test packages/sdk/test/unit/orchestration-workspace-check-golden.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    MAX_WORKSPACE_EXTRAS,
    validateWorkspaceText,
    sameWorkspace,
    sameWorkingFolder,
    workingFolderOf,
    mergeWorkspaceChange,
    checkDefaultFolder,
} from "../../dist/workspace-check.js";

const VALIDATE_CORPUS = [
    {
        label: "plain root only",
        input: { root: "shared" },
        expected: { ok: true, workspace: { schema: 1, root: "shared" } },
    },
    {
        label: "dot and trailing slash normalize cleanly",
        input: { schema: 1, root: "git", folder: "sessions/abc/app/" },
        expected: { ok: true, workspace: { schema: 1, root: "git", folder: "sessions/abc/app" } },
    },
    {
        label: "folder '.' omits folder",
        input: { root: "shared", folder: "." },
        expected: { ok: true, workspace: { schema: 1, root: "shared" } },
    },
    {
        label: "extra named git-objects-cache accepted as on main (D4-M1 replay)",
        input: {
            root: "home",
            folder: "users/bob/work",
            extra: {
                "git-objects-cache": { root: "home", folder: "users/bob/cache" },
            },
        },
        expected: {
            ok: true,
            workspace: {
                schema: 1,
                root: "home",
                folder: "users/bob/work",
                extra: {
                    "git-objects-cache": { root: "home", folder: "users/bob/cache" },
                },
            },
        },
    },
    {
        label: "optional extra keeps required:false and drops required:true, sorts keys",
        input: {
            root: "git",
            folder: "sessions/s1/app",
            extra: {
                z_opt: { root: "shared", folder: "docs/", required: false },
                a_req: { root: "home", folder: "users/bob", required: true },
            },
        },
        expected: {
            ok: true,
            workspace: {
                schema: 1,
                root: "git",
                folder: "sessions/s1/app",
                extra: {
                    a_req: { root: "home", folder: "users/bob" },
                    z_opt: { root: "shared", folder: "docs", required: false },
                },
            },
        },
    },
    {
        label: "empty extra map dropped",
        input: { root: "git", folder: "app", extra: {} },
        expected: { ok: true, workspace: { schema: 1, root: "git", folder: "app" } },
    },
    {
        label: "at MAX_WORKSPACE_EXTRAS (4) accepted",
        input: {
            root: "git",
            folder: "app",
            extra: {
                e1: { root: "r1" },
                e2: { root: "r2" },
                e3: { root: "r3" },
                e4: { root: "r4" },
            },
        },
        expected: {
            ok: true,
            workspace: {
                schema: 1,
                root: "git",
                folder: "app",
                extra: {
                    e1: { root: "r1" },
                    e2: { root: "r2" },
                    e3: { root: "r3" },
                    e4: { root: "r4" },
                },
            },
        },
    },
    {
        label: "above MAX_WORKSPACE_EXTRAS (5) refused WORKSPACE_PATH_INVALID",
        input: {
            root: "git",
            folder: "app",
            extra: {
                e1: { root: "r1" },
                e2: { root: "r2" },
                e3: { root: "r3" },
                e4: { root: "r4" },
                e5: { root: "r5" },
            },
        },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: `a workspace has at most ${MAX_WORKSPACE_EXTRAS} extra folders; this one names 5`,
        },
    },
    {
        label: "reserved extra name 'work' refused WORKSPACE_PATH_INVALID",
        input: { root: "git", folder: "app", extra: { work: { root: "shared" } } },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folder name "work" is reserved (canvas apps call the working folder that); pick another name',
        },
    },
    {
        label: "reserved prototype extra name 'constructor' refused WORKSPACE_PATH_INVALID",
        input: { root: "git", folder: "app", extra: { constructor: { root: "shared" } } },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folder name "constructor" is reserved; pick another name',
        },
    },
    {
        label: "invalid extra name (uppercase / leading dash / >32 chars) refused",
        input: { root: "git", folder: "app", extra: { BadName: { root: "shared" } } },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folder name "BadName" must be 1-32 lowercase letters, digits, "-" or "_", starting with a letter or digit',
        },
    },
    {
        label: "extra name >32 chars refused",
        input: { root: "git", folder: "app", extra: { ["a".repeat(33)]: { root: "shared" } } },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: `extra folder name "${"a".repeat(33)}" must be 1-32 lowercase letters, digits, "-" or "_", starting with a letter or digit`,
        },
    },
    {
        label: "unknown top-level field refused",
        input: { root: "git", folder: "app", readOnly: true },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'unknown workspace field "readOnly"; expected root, folder and extra',
        },
    },
    {
        label: "unknown extra field refused",
        input: { root: "git", folder: "app", extra: { docs: { root: "shared", readOnly: true } } },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'unknown field "readOnly" in extra folder "docs"; expected root, folder and required',
        },
    },
    {
        label: "unsupported schema refused",
        input: { schema: 2, root: "git" },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: "unsupported workspace schema 2; this version supports schema 1",
        },
    },
    {
        label: "parent traversal '..' refused",
        input: { root: "git", folder: "../escape" },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: "workspace folder must stay inside the root",
        },
    },
    {
        label: "leading slash refused",
        input: { root: "git", folder: "/abs" },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: "workspace folder must be relative to the root",
        },
    },
    {
        label: "root longer than 128 chars refused",
        input: { root: "r".repeat(129) },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: "workspace root is longer than 128 characters",
        },
    },
    {
        label: "folder longer than 1024 chars refused",
        input: { root: "git", folder: "f".repeat(1025) },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: "workspace folder is longer than 1024 characters",
        },
    },
    {
        label: "overlapping working and extra folder refused",
        input: {
            root: "home",
            folder: "users/bob",
            extra: { sub: { root: "home", folder: "users/bob/sub" } },
        },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folder "sub" overlaps the working folder; pick a folder outside it',
        },
    },
    {
        label: "overlapping extra folders refused",
        input: {
            root: "git",
            folder: "app",
            extra: {
                a: { root: "shared", folder: "team" },
                b: { root: "shared", folder: "team/sub" },
            },
        },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folders "a" and "b" overlap; each must be a separate folder',
        },
    },
    {
        label: "null extra value rejected by validateWorkspaceText (allowNull=false)",
        input: {
            root: "home",
            folder: "users/bob/work",
            extra: { "git-objects-cache": null },
        },
        expected: {
            ok: false,
            code: "WORKSPACE_PATH_INVALID",
            message: 'extra folder "git-objects-cache" must be an object with a root, an optional folder and an optional required flag',
        },
    },
];

test("RS-1 golden: validateWorkspaceText matches main (a8a2e2fc3) across corpus", () => {
    for (const tc of VALIDATE_CORPUS) {
        const actual = validateWorkspaceText(tc.input);
        assert.deepEqual(actual, tc.expected, `validateWorkspaceText mismatch for "${tc.label}"`);
    }
});

test("RS-1 golden: workingFolderOf, sameWorkingFolder, sameWorkspace match main (a8a2e2fc3)", () => {
    const wsA = {
        schema: 1,
        root: "home",
        folder: "users/bob/work",
        extra: {
            "git-objects-cache": { root: "home", folder: "users/bob/cache" },
            shared: { root: "shared", required: false },
        },
    };
    const wsASame = {
        schema: 1,
        root: "home",
        folder: "users/bob/work",
        extra: {
            shared: { root: "shared", required: false },
            "git-objects-cache": { root: "home", folder: "users/bob/cache" },
        },
    };
    const wsDiffExtra = {
        schema: 1,
        root: "home",
        folder: "users/bob/work",
        extra: {
            "git-objects-cache": { root: "home", folder: "users/bob/cache", required: false },
        },
    };
    const wsRootOnly = { schema: 1, root: "shared" };

    assert.deepEqual(workingFolderOf(wsA), { schema: 1, root: "home", folder: "users/bob/work" });
    assert.deepEqual(workingFolderOf(wsRootOnly), { schema: 1, root: "shared" });

    assert.equal(sameWorkingFolder(null, undefined), true);
    assert.equal(sameWorkingFolder(wsA, null), false);
    assert.equal(sameWorkingFolder(wsA, wsDiffExtra), true);
    assert.equal(sameWorkingFolder(wsA, wsRootOnly), false);

    assert.equal(sameWorkspace(null, undefined), true);
    assert.equal(sameWorkspace(wsA, null), false);
    assert.equal(sameWorkspace(wsA, wsASame), true);
    assert.equal(sameWorkspace(wsA, wsDiffExtra), false);
});

test("RS-1 golden: null removal via mergeWorkspaceChange and git-objects-* default folder match main (a8a2e2fc3)", () => {
    const current = {
        schema: 1,
        root: "home",
        folder: "users/bob/work",
        extra: {
            "git-objects-cache": { root: "home", folder: "users/bob/cache" },
            shared: { root: "shared" },
        },
    };
    const removed = mergeWorkspaceChange(current, { extra: { "git-objects-cache": null } });
    assert.deepEqual(removed, {
        ok: true,
        next: {
            schema: 1,
            root: "home",
            folder: "users/bob/work",
            extra: { shared: { root: "shared" } },
        },
        changesWorkingFolder: false,
        extraPatch: { "git-objects-cache": null },
        added: [],
        removed: ["git-objects-cache"],
        replaced: [],
    });

    const defOk = checkDefaultFolder("git-objects-cache", { root: "shared" });
    assert.deepEqual(defOk, {
        ok: true,
        name: "git-objects-cache",
        folder: { root: "shared", required: false },
    });

    const defReserved = checkDefaultFolder("work", { root: "shared" });
    assert.deepEqual(defReserved, {
        ok: false,
        code: "WORKSPACE_PATH_INVALID",
        message: 'default folder name "work" is reserved',
    });
});
