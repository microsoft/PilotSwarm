import { webhookIsOpen } from "./webhook-state.js";
import { preloadWebhookView } from "./webhook-view.browser.js";

const methodNames = [
    "_patchWebhooks", "_webhookRequest", "setWebhookTab", "setWebhookSession", "refreshAdminWebhooks",
    "_loadWebhookList", "_loadWebhookHealth", "_loadWebhookSignalState", "_loadWebhookReceipts",
    "loadWebhookReceipt", "selectWebhookResource", "stepWebhookResource", "scrollWebhookDetails",
    "setWebhookScrollLimit", "pageWebhookReceipts", "openWebhookEditor", "setWebhookEditorField",
    "stepWebhookEditorField", "editWebhookFieldInput", "closeWebhookDialog", "submitWebhookEditor",
    "requestWebhookRevoke", "requestWebhookReplay", "confirmWebhookAction", "showWebhookResourceReceipts",
    "openWebhookReceiptSession", "getWebhookCapability", "copyWebhookCapability", "copyWebhookConnectorUrl",
    "_copyWebhookUrl",
];

/** @internal Browser-only loading boundary; the shared implementation owns all policy and capabilities. */
export function createLazyWebhookController(load = async () => {
    const [controller] = await Promise.all([import("./webhook-controller.js"), preloadWebhookView()]);
    return controller;
}) {
    const entries = new WeakMap();
    let modulePromise;
    const entryFor = controller => {
        let entry = entries.get(controller);
        if (!entry) { entry = { epoch: 0 }; entries.set(controller, entry); }
        return entry;
    };
    function initializeWebhookController(controller) {
        const entry = entryFor(controller);
        entry.epoch++;
        entry.activation = null;
        controller.dispatch({ type: "admin/webhooks/patch", patch: { activating: false } });
        entry.module?.initializeWebhookController(controller);
    }
    function disposeWebhookController(controller) {
        const entry = entryFor(controller);
        entry.epoch++;
        entry.activation = null;
        if (entry.module) entry.module.disposeWebhookController(controller);
        else controller.dispatch({ type: "admin/webhooks/dispose" });
    }
    const webhookControllerMethods = Object.fromEntries(methodNames.map(name => [name, function (...args) {
        const entry = entryFor(this);
        if (entry.module) return entry.module.webhookControllerMethods[name].apply(this, args);
        if (name === "getWebhookCapability") return null;
        if (name === "closeWebhookDialog") {
            this.dispatch({ type: "admin/webhooks/closeDialog" });
            return;
        }
        const state = this.getState();
        if (!webhookIsOpen(state)) return;
        const generation = state.admin.webhooks.generation;
        if (entry.activation?.epoch === entry.epoch && entry.activation.generation === generation) {
            return name === "refreshAdminWebhooks" ? entry.activation.promise : undefined;
        }
        if (state.admin.webhooks.pending) return;
        const epoch = entry.epoch;
        const activation = entry.activation = { epoch, generation };
        this.dispatch({ type: "admin/webhooks/patch", patch: { activating: true, error: null }, generation });
        activation.promise = (async () => {
            let module;
            try {
                if (!modulePromise) {
                    const loading = modulePromise = Promise.resolve().then(load);
                    void loading.catch(() => { if (modulePromise === loading) modulePromise = undefined; });
                }
                module = await modulePromise;
            }
            catch {
                if (entry.epoch === epoch && this.getState().admin.webhooks.generation === generation && webhookIsOpen(this.getState())) {
                    this.dispatch({ type: "admin/webhooks/patch", generation, patch: {
                        activating: false, error: "Unable to load webhook settings. Refresh to try loading again, or Reload the portal.",
                    } });
                }
                return;
            }
            if (entry.epoch !== epoch) return;
            if (!entry.module) {
                entry.module = module;
                module.initializeWebhookController(this);
                Object.assign(this, module.webhookControllerMethods);
            }
            if (entry.activation !== activation || !webhookIsOpen(this.getState())
                || this.getState().admin.webhooks.generation !== generation) return;
            this.dispatch({ type: "admin/webhooks/patch", generation, patch: { activating: false, error: null } });
            return module.webhookControllerMethods[name].apply(this, args);
        })().finally(() => {
            if (entry.activation !== activation) return;
            entry.activation = null;
            if (entry.epoch === epoch && this.getState().admin.webhooks.generation === generation) {
                this.dispatch({ type: "admin/webhooks/patch", generation, patch: { activating: false } });
            }
        });
        return activation.promise;
    }]));
    return { initializeWebhookController, disposeWebhookController, webhookControllerMethods };
}

export const {
    initializeWebhookController, disposeWebhookController, webhookControllerMethods,
} = createLazyWebhookController();
