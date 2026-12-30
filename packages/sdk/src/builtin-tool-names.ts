/**
 * The Copilot CLI built-in tools a deployment may name in the worker's toolScopeOverrides, the background-agent tools
 * included (read_agent and list_agents always, write_agent when native tasks are off; Copilot CLI 1.0.112). They are
 * built-ins like PilotSwarm's own tools: they run as the default identity and are visible to every configured identity
 * unless toolScopeOverrides replaces the list (identity-registry.ts). This is the policy catalog for those overrides,
 * not a collision list (reserved-tool-names.ts).
 */
export const COPILOT_CLI_BUILTIN_TOOL_NAMES: readonly string[] = Object.freeze([
    "bash", "read_bash", "write_bash", "stop_bash", "list_bash",
    "view", "create", "edit", "grep", "rg", "glob", "apply_patch",
    "web_fetch", "task", "sql", "skill",
    "read_agent", "list_agents", "write_agent",
]);

/** The tools that run a command (reading or listing a running one asks for nothing). */
const CLI_SHELL_TOOLS = ["bash", "powershell"];
/** The CLI tools behind each permission request kind. A shell command also asks for the paths it reads or writes. */
const CLI_TOOLS_BY_PERMISSION_KIND: ReadonlyMap<string, readonly string[]> = new Map([
    ["shell", CLI_SHELL_TOOLS],
    ["read", ["view", "grep", "rg", "glob", ...CLI_SHELL_TOOLS]],
    ["write", ["create", "edit", "apply_patch", "str_replace_editor", ...CLI_SHELL_TOOLS]],
    ["url", ["web_fetch", ...CLI_SHELL_TOOLS]],
]);
/** The CLI tools that ask for permission as this kind; none for another kind. */
export const cliToolsOfPermissionKind = (kind: string): readonly string[] => CLI_TOOLS_BY_PERMISSION_KIND.get(kind) ?? [];

/**
 * Every tool PilotSwarm itself defines (its built-ins), including those it defines only at start() (artifact, sweeper,
 * distiller and resource-manager tools) or per session (facts, graph, inspect, provider, feature, MOTD, agent-manager and
 * Workflow tools, by role or store). The worker validates toolScopeOverrides against this static inventory at
 * construction, so a deployment can name any of them before the first of them is created. A unit test keeps it equal
 * to the reserved platform namespace and the session tool definitions.
 */
export const PILOTSWARM_BUILTIN_TOOL_NAMES: readonly string[] = Object.freeze([
    "adopt_legacy_system_github_key", "ask_user", "bulk_store_facts", "cancel_agent", "canvas_kv", "check_agents",
    "child_workflows", "cleanup_session", "compact_database", "complete_agent", "complete_workflow_node",
    "context_health", "create_agent_session", "create_motd", "create_signal_webhook", "create_tools_sandbox", "cron",
    "cron_at", "decide", "delete_agent", "delete_fact", "delete_motd", "delete_tools_sandbox",
    "detach_tools_sandbox_session", "diff_agent_versions", "dismiss_motd", "draw_canvas", "enable_workflows",
    "facts_force_purge", "facts_purge_tombstones", "facts_read_uncrawled", "facts_search", "facts_set_crawled",
    "facts_similar", "facts_tombstone_stats", "find_canvas_app", "force_terminate_session",
    "get_cluster_feature_flags", "get_current_motd", "get_database_stats", "get_infrastructure_stats",
    "get_legacy_provider_migration_status", "get_model_defaults", "get_motd_image", "get_my_feature_flags",
    "get_provider_defaults", "get_provider_status", "get_provider_usage", "get_provider_usage_agents",
    "get_provider_usage_grid", "get_provider_usage_summary", "get_session_workspace", "get_storage_stats",
    "get_system_stats", "get_tools_sandbox", "get_tools_sandbox_defaults", "get_user_feature_flags",
    "graph_archive_namespace", "graph_delete_edge", "graph_delete_namespace", "graph_delete_node",
    "graph_get_namespace", "graph_list_namespaces", "graph_merge_nodes", "graph_neighbourhood",
    "graph_remove_evidence", "graph_search_edges", "graph_search_nodes", "graph_stats", "graph_upsert_edge",
    "graph_upsert_namespace", "graph_upsert_node", "import_agent_package", "invoke_admin_operation",
    "list_admin_contributions", "list_agent_packages", "list_all_sessions", "list_artifacts", "list_available_models",
    "list_feature_flag_changes", "list_feature_flag_users", "list_feature_flags", "list_logical_identities",
    "list_motds", "list_orchestrations_by_status", "list_paused_sessions", "list_providers",
    "list_session_capabilities", "list_sessions", "list_tools_sandbox_profiles", "list_tools_sandboxes", "load_agent",
    "load_agent_guidelines", "load_skill", "manage_agent_session", "manage_embedder", "manage_provider",
    "manage_system_session_model", "message_agent", "message_agent_session", "pin_agent_package_version",
    "propose_agent_patch", "provider_hold", "prune_orchestrations", "ps_list_agents", "publish_agent_package",
    "publish_canvas_app", "purge_old_events", "purge_orphaned_blobs", "read_agent_events", "read_agent_package",
    "read_agent_package_file", "read_artifact", "read_canvas", "read_embedder_status", "read_execution_history",
    "read_facts", "read_facts_tombstone_stats", "read_fleet_graph_node_usage", "read_fleet_retrieval_usage",
    "read_fleet_skill_usage", "read_fleet_stats", "read_orchestration_stats", "read_session_facts_stats",
    "read_session_graph_edge_search_usage", "read_session_graph_node_usage", "read_session_graph_searches",
    "read_session_info", "read_session_metric_summary", "read_session_retrieval_usage", "read_session_signals",
    "read_session_skill_usage", "read_session_tokens_by_model", "read_session_tree_facts_stats",
    "read_session_tree_retrieval_usage", "read_session_tree_skill_usage", "read_session_tree_stats",
    "read_shared_facts_stats", "read_transcript_page", "read_user_stats", "read_webhook_metrics",
    "read_webhook_receipt", "read_webhook_receipts", "read_workflow", "regenerate_agent", "regenerate_context",
    "reply_session_message", "report_cycle", "reset_cluster_feature_flag", "respond_session_request",
    "restart_tools_sandbox", "retire_tools_sandbox", "scale_workers", "scan_completed_sessions",
    "search_capabilities", "search_skills", "send_session_message", "send_workflow_input",
    "set_agent_package_enabled", "set_cluster_feature_flag", "set_model_default", "set_my_feature_flag",
    "set_provider_allowance", "set_provider_default", "set_provider_limit", "set_provider_system_use",
    "set_session_model", "set_session_workspace", "set_system_model_default", "set_tools_sandbox_default",
    "set_user_feature_flag", "show_artifact", "show_canvas", "spawn_agent", "spawn_workflow",
    "stage_agent_package_edit", "stop_agent_turn", "stop_tools_sandbox_compute", "store_fact",
    "tools_sandbox_cancel_call", "tools_sandbox_cleanup_ensure", "tools_sandbox_cleanup_status",
    "tools_sandbox_read_output", "unset_my_feature_flag", "unset_user_feature_flag", "update_canvas",
    "update_workflow", "use_package", "wait", "wait_for_agents", "wait_for_any", "wait_for_signal", "wait_on_worker",
    "workflow_definition", "write_artifact",
]);
