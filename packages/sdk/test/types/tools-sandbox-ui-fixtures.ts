/**
 * Compile-time contract verification for Unit 6b portal test fixtures.
 * Imports only the built public SDK entry point (`dist/index.d.ts`), and is
 * compiled by `packages/sdk/test/unit/tools-sandbox-ui-fixtures-types.test.mjs`.
 */
import type {
    AdminContribution,
    ToolsSandboxDetailView,
    ToolsSandboxDirectory,
    ToolsSandboxFolder,
    ToolsSandboxProfile,
    ToolsSandboxWorkspace,
    ToolsSandboxWorkspaceSummary,
} from "../../dist/index.js";

export const CONTRACT_FIXTURE_PROFILE: ToolsSandboxProfile = {
    profileId: "proc-runtime24",
    revision: "r1",
    label: "Build West · Node 24",
    accessSummary: "Authorized workspace folders",
    modes: ["dedicated", "shared"],
    available: true,
    programs: ["node", "git"],
    supportsBackground: true,
};

export const CONTRACT_FIXTURE_FOLDERS: readonly ToolsSandboxFolder[] = [
    {
        name: "work",
        sourceRef: "src-work-cart",
        checkoutRef: "chk-cart-01",
        readOnly: false,
        required: true,
    },
    {
        name: "git-objects-cart",
        sourceRef: "src-git-objects-cart",
        checkoutRef: null,
        readOnly: true,
        required: true,
    },
];

export const CONTRACT_FIXTURE_WORKING_DIR: ToolsSandboxDirectory = {
    folder: "work",
    relativePath: "cart",
};

export const CONTRACT_FIXTURE_WORKSPACE: ToolsSandboxWorkspace = {
    workspaceRef: "ws-box-42",
    revision: "rev-ws-1",
    folders: CONTRACT_FIXTURE_FOLDERS,
    workingDirectory: CONTRACT_FIXTURE_WORKING_DIR,
};

export const CONTRACT_FIXTURE_WORKSPACE_SUMMARY: ToolsSandboxWorkspaceSummary = {
    revision: "rev-ws-1",
    folders: [
        { name: "work", readOnly: false, required: true },
        { name: "git-objects-cart", readOnly: true, required: true },
    ],
    workingDirectory: CONTRACT_FIXTURE_WORKING_DIR,
};

// Negative contract checks: invented UI shapes must fail to compile.
export const BAD_WORKING_DIR: ToolsSandboxWorkspaceSummary = {
    revision: "rev-1",
    folders: [],
    // @ts-expect-error workingDirectory must be { folder, relativePath } | null, never a raw string.
    workingDirectory: "git/cart",
};

export const BAD_FOLDER: ToolsSandboxFolder = {
    // @ts-expect-error folders use { name, readOnly, required }, never { alias, access }.
    alias: "work",
    access: "rw",
};

export type AssertAdminContribution = AdminContribution;
export type AssertDetailView = ToolsSandboxDetailView;

