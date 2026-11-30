import React from "react";
import { selectMotd } from "../../core/src/motd.js";
import { useControllerSelector } from "./use-controller-state.js";
import { MotdSplash } from "./lazy-surfaces.js";

export function MotdOverlay({ controller, mobile = false }) {
    const state = useControllerSelector(controller, root => root.motd);
    const auth = useControllerSelector(controller, root => root.auth);
    const profile = useControllerSelector(controller, root => root.admin.profile);
    const view = selectMotd({ motd: state, auth, admin: { profile } });
    if (!view.message) return null;
    const message = view.message;
    return React.createElement(MotdSplash, {
        key: `${view.preview ? "preview" : "current"}:${message.motdId}`,
        message,
        pictures: message.pictures || view.images[message.motdId] || {},
        mobile: mobile || view.mobile,
        preview: view.preview,
        onDismiss: () => { void controller.dismissCurrentMotd(); },
    });
}
