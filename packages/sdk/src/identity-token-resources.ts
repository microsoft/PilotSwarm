/**
 * Identity sessions: the resources a user token can be requested for.
 *
 * Each resource names its Entra resource (application ID URI or GUID), the
 * delegated scopes the portal requests (space-separated, all of that resource), and the audiences the portal accepts
 * when it validates the token. PILOTSWARM_IDENTITY_TOKEN_RESOURCES (JSON)
 * adds resources. Refresh-token scopes (offline_access) are never allowed:
 * only access tokens reach the server.
 *
 * The "ado" resource is the pinned consent profile and cannot be
 * overridden; its only audience is the ADO resource GUID.
 */
import { IdentitySessionError } from "./identity-sessions.js";
import { IDENTITY_ADO_PROFILE } from "./identity-token-profile.js";

export const IDENTITY_TOKEN_RESOURCES_ENV = "PILOTSWARM_IDENTITY_TOKEN_RESOURCES";
export const IDENTITY_TOKEN_RESOURCE_UNKNOWN = "IDENTITY_TOKEN_RESOURCE_UNKNOWN";
export const IDENTITY_TOKEN_RESOURCE_INVALID = "IDENTITY_TOKEN_RESOURCE_INVALID";

export const ADO_RESOURCE_ID = IDENTITY_ADO_PROFILE.adoResource;

export interface IdentityTokenResource {
    key: string;
    displayName: string;
    resource: string;
    scope: string;
    audiences: string[];
}

export type IdentityTokenResources = Record<string, IdentityTokenResource>;

const DEFAULTS: Record<string, Omit<IdentityTokenResource, "key">> = {
    ado: {
        displayName: "Azure DevOps",
        resource: IDENTITY_ADO_PROFILE.adoResource,
        scope: IDENTITY_ADO_PROFILE.adoScope,
        audiences: [...IDENTITY_ADO_PROFILE.adoAudiences],
    },
};

function invalid(message: string): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_RESOURCE_INVALID, 500);
}

const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function scopeResource(scope: string): string {
    const slash = scope.lastIndexOf("/");
    return slash > 0 ? scope.slice(0, slash) : "";
}

function validate(key: string, value: Omit<IdentityTokenResource, "key">): IdentityTokenResource {
    if (!KEY_PATTERN.test(key)) throw invalid(`Identity token resource key "${key}" is not valid.`);
    const scope = String(value.scope ?? "").trim();
    const scopes = scope.split(/\s+/).filter(Boolean);
    if (scopes.length === 0) throw invalid(`Identity token resource "${key}" needs a scope.`);
    if (scopes.some((s) => /\/\.default$/i.test(s))) throw invalid(`Identity token resource "${key}" cannot request /.default; name each scope.`);
    if (scopes.some((s) => /^(offline_access|openid|profile|email)$/i.test(s) || /offline_access/i.test(s))) {
        throw invalid(`Identity token resource "${key}" cannot request ${scope}; only access-token scopes are allowed.`);
    }
    const resource = String(value.resource ?? "").trim() || scopeResource(scopes[0]);
    if (!resource) throw invalid(`Identity token resource "${key}" needs a resource.`);
    if (scopes.some((s) => scopeResource(s) !== resource)) throw invalid(`The scope of identity token resource "${key}" must belong to its resource.`);
    const audiences = Array.isArray(value.audiences) && value.audiences.length
        ? value.audiences.map((a) => String(a)).filter(Boolean)
        : [resource];
    return {
        key,
        displayName: String(value.displayName ?? "").trim() || key,
        resource,
        scope: scopes.join(" "),
        audiences,
    };
}

export function resolveIdentityTokenResources(env: Record<string, string | undefined> | null | undefined): IdentityTokenResources {
    const merged: Record<string, any> = {};
    for (const [key, value] of Object.entries(DEFAULTS)) merged[key] = { ...value };
    const raw = env?.[IDENTITY_TOKEN_RESOURCES_ENV];
    if (raw != null && String(raw).trim()) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(String(raw));
        } catch {
            throw invalid(`${IDENTITY_TOKEN_RESOURCES_ENV} is not valid JSON.`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid(`${IDENTITY_TOKEN_RESOURCES_ENV} must be a JSON object.`);
        for (const [key, override] of Object.entries(parsed as Record<string, any>)) {
            if (!override || typeof override !== "object") throw invalid(`Identity token resource "${key}" must be an object.`);
            if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) throw invalid(`Identity token resource "${key}" is pinned and cannot be overridden.`);
            const base = merged[key] ?? {};
            const next = { ...base, ...override };
            // A new scope for a known resource keeps the resource; a new resource without audiences gets its own.
            if (override.resource && !override.audiences) next.audiences = undefined;
            merged[key] = next;
        }
    }
    const out: IdentityTokenResources = {};
    for (const [key, value] of Object.entries(merged)) out[key] = validate(key, value);
    return Object.freeze(out);
}

export function getIdentityTokenResource(resources: IdentityTokenResources, key: string): IdentityTokenResource {
    const found = resources && Object.prototype.hasOwnProperty.call(resources, key) ? resources[key] : undefined;
    if (!found) throw new IdentitySessionError(`No user token resource "${key}" is configured.`, IDENTITY_TOKEN_RESOURCE_UNKNOWN, 400);
    return found;
}
