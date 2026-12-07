/**
 * Identity sessions: the resources a user token can be requested for.
 *
 * Each resource names its Entra resource (application ID URI or GUID) and the
 * audiences the portal accepts when it validates the token. The browser always
 * asks for `<resource>/.default`: the app registration's tenant consent decides
 * the token's scopes, and the server keeps no scope allow-list or deny-list.
 * PILOTSWARM_IDENTITY_TOKEN_RESOURCES (JSON) adds resources; a resource cannot
 * name its own scopes. Only access tokens reach the server; the browser (MSAL)
 * keeps any refresh token.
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
        scope: `${IDENTITY_ADO_PROFILE.adoResource}/.default`,
        audiences: [...IDENTITY_ADO_PROFILE.adoAudiences],
    },
};

function invalid(message: string): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_RESOURCE_INVALID, 500);
}

const KUSTO_KEY = "kusto";
const KUSTO_RESOURCE = "https://kusto.kusto.windows.net";
/** The ADX resource URI and its first-party application id, the two audiences an ADX token carries. */
const KUSTO_AUDIENCES: readonly string[] = Object.freeze([KUSTO_RESOURCE, "2746ea77-4702-4b45-80ca-3c97e680e8b7"]);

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
    // The kusto key only ever names the Azure Data Explorer resource, so a Kusto query never carries another token.
    if (key === KUSTO_KEY && (resource !== KUSTO_RESOURCE || audiences.some((a) => !KUSTO_AUDIENCES.includes(a)))) {
        throw invalid(`Identity token resource "${key}" must be ${KUSTO_RESOURCE}.`);
    }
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
            // A new resource without audiences gets its own.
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
