/**
 * Identity sessions: the resources a user token can be requested for.
 *
 * Each resource names its Entra resource (application ID URI or GUID) and the
 * audiences the portal accepts when it validates the token. The browser always
 * asks for `<resource>/.default`: the app registration's tenant consent decides
 * the token's scopes, and the server keeps no scope allow-list or deny-list.
 * PILOTSWARM_IDENTITY_TOKEN_RESOURCES (JSON) adds resources; a resource cannot
 * name its own scopes. Only access tokens reach the server; the browser (MSAL)
 * keeps any refresh token. There are no built-in resources: the deployment
 * names every resource its tools may ask a user token for.
 */
import { IdentitySessionError } from "./identity-sessions.js";

export const IDENTITY_TOKEN_RESOURCES_ENV = "PILOTSWARM_IDENTITY_TOKEN_RESOURCES";
export const IDENTITY_TOKEN_RESOURCE_UNKNOWN = "IDENTITY_TOKEN_RESOURCE_UNKNOWN";
export const IDENTITY_TOKEN_RESOURCE_INVALID = "IDENTITY_TOKEN_RESOURCE_INVALID";

export interface IdentityTokenResource {
    key: string;
    displayName: string;
    resource: string;
    scope: string;
    audiences: string[];
}

export type IdentityTokenResources = Record<string, IdentityTokenResource>;

function invalid(message: string): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_RESOURCE_INVALID, 500);
}

const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function defaultScope(resource: string): string {
    return `${resource}/.default`;
}

function validate(key: string, value: Omit<IdentityTokenResource, "key">): IdentityTokenResource {
    if (!KEY_PATTERN.test(key)) throw invalid(`Identity token resource "${key}" is not valid.`);
    const resource = String(value.resource ?? "").trim().replace(/\/+$/u, "");
    if (!resource) throw invalid(`Identity token resource "${key}" needs a resource.`);
    if (!/^[A-Za-z0-9][A-Za-z0-9:/._-]{0,240}$/.test(resource) || /\/\.default$/i.test(resource)) {
        throw invalid(`Identity token resource "${key}" has a resource that is not valid.`);
    }
    const scope = defaultScope(resource);
    // The scope is always derived; a configured one is accepted only when it is that same `<resource>/.default`.
    if (value.scope != null && String(value.scope).trim() !== scope) {
        throw invalid(`Identity token resource "${key}" cannot name its scopes; the browser asks for ${scope}.`);
    }
    const audiences = Array.isArray(value.audiences) && value.audiences.length
        ? value.audiences.map((a) => String(a)).filter(Boolean)
        : [resource];
    return {
        key,
        displayName: String(value.displayName ?? "").trim() || key,
        resource,
        scope,
        audiences,
    };
}

export function resolveIdentityTokenResources(env: Record<string, string | undefined> | null | undefined): IdentityTokenResources {
    const merged: Record<string, any> = {};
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
            merged[key] = { ...override };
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

/**
 * The configured resource a tool names by its audience: the resource itself or one of its accepted audiences.
 * Unknown refuses with IDENTITY_TOKEN_RESOURCE_UNKNOWN; a token is only ever minted for a configured resource.
 */
export function identityTokenResourceForAudience(resources: IdentityTokenResources, audience: unknown): IdentityTokenResource {
    const want = typeof audience === "string" ? audience.trim().replace(/\/+$/u, "") : "";
    const found = want ? Object.values(resources ?? {}).find((r) => r.resource === want || r.audiences.includes(want)) : undefined;
    if (!found) throw new IdentitySessionError("No user token resource is configured for this audience.", IDENTITY_TOKEN_RESOURCE_UNKNOWN, 400);
    return found;
}
