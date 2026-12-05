export declare const SETTING_KEYS: Readonly<{ mode: string; duroxideAuth: string; remoteAuth: string; workspaces: string; workspaceRepos: string }>;
export interface WorkspaceRepo { upstream: string; sandbox: true; adopt?: { agents?: boolean; skills?: boolean; instructions?: boolean } }
export declare const DEFAULT_WORKSPACE_REPOS: Readonly<Record<string, WorkspaceRepo>>;
export declare const WORKSPACE_SETTINGS: readonly string[];
export declare function resolveWorkspaces(settings: { workspaces?: string | null; workspaceRepos?: string | null }):
    { enabled: false } | { enabled: true; repos: Record<string, WorkspaceRepo> };
export declare const PARAMETERS: Readonly<{
    machineName: string; remoteDatabaseUrl: string; duroxideDatabaseUrl: string;
}>;
export declare const COPILOT_TOKEN_SETTINGS: readonly string[];
export declare const INHERITED_STORAGE_SETTINGS: readonly string[];
export declare const NON_USER_AZURE_CREDENTIAL_SETTINGS: readonly string[];

export interface Settings {
    mode?: string | null;
    remoteAuth?: string | null;
    duroxideAuth?: string | null;
}

export type Mode =
    | { kind: "local"; database: "container" | "connection-string" }
    | { kind: "remote"; auth: "entra" | "password"; duroxideAuth: "entra" | "password" };

export declare function resolveMode(settings: Settings, env?: Record<string, string | undefined>): Mode;
export declare function validateParameters(values: { localDatabaseUrl?: string; machineName?: string; remoteDatabaseUrl?: string; auth?: "entra" | "password"; duroxideDatabaseUrl?: string }): string[];
export declare function remoteDatabaseUrl(value: string | null | undefined, auth?: "entra" | "password"): string;
export declare function defaultMachineName(hostname?: string): string;
export declare function validateMachineName(value: string | null | undefined): string;
export declare function resolveEntraUser(run?: (args: string[], message?: string) => string): string;