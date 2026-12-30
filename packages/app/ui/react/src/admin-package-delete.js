export async function confirmAdminPackageDelete(controller, detail, onDeleted) {
    if (window.confirm(`Delete ${detail.name}? Every version and its artifacts are removed. Live sessions using its agents will fail on their next turn.`)) {
        await controller.runAdminPackageAction("delete");
        if (!controller.getState().admin.packages.selectedName) onDeleted?.();
    }
}
