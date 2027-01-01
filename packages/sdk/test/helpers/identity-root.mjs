// Test-only (BC14): a root create names its exact registered identity and that identity's verified provider pin, as a
// create boundary passes them to storage (PgSessionCatalog refuses a root without them; it never defaults). Children
// pass neither: they inherit. Import the flavor whose registry the catalog under test uses (dist).
import { identityRegistry, rootIdentityBinding } from "../../dist/identity-registry.js";

/** Catalog createSession options for a root under `name` (default: the sealed registry's default identity). */
export function rootBinding(name) {
    const id = name ?? identityRegistry().defaultIdentity().id;
    const binding = rootIdentityBinding(id);
    return { identityId: id, identityPin: binding ? binding.identityPin : null };
}

/** createWorkflowSession options for a parentless Workflow root under `name` (default: the registry default). */
export function workflowRootBinding(name) {
    const { identityId, identityPin } = rootBinding(name);
    return { identity: { identityId, identityPin } };
}
