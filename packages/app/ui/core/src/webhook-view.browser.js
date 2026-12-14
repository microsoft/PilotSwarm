import { webhookIsOpen } from "./webhook-state.js";

/** @internal Optional Settings projection; the shared view owns every policy decision. */
export function createLazyWebhookView(load = () => import("./webhook-view.js")) {
    let projection;
    return {
        async preloadWebhookView() {
            projection = (await load()).selectWebhookConsole;
        },
        selectWebhookConsole(state) {
            if (projection) return projection(state);
            const value = state.admin?.webhooks;
            return {
                visible: webhookIsOpen(state), loading: true, rows: [],
                tab: value?.tab, error: value?.error, loadError: null,
                pending: value?.pending, help: "Loading webhook settings…",
            };
        },
    };
}

export const { preloadWebhookView, selectWebhookConsole } = createLazyWebhookView();
