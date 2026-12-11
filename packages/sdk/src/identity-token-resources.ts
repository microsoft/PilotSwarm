/**
 * Identity sessions: the targets a user credential can be requested for.
 *
 * PILOTSWARM_IDENTITY_TOKEN_RESOURCES (JSON) names every target. Each target names its `provider`, a registered
 * delegated credential provider; there is no default provider and no built-in target. The provider validates the
 * rest of the entry and derives what the browser asks for. Core keeps the key, the display name and the
 * provider's opaque output.
 */
import { IdentitySessionError } from "./identity-sessions.js";
import crypto from "node:crypto";
import {
    delegatedCredentialProviders,
    IDENTITY_TOKEN_PROVIDER_UNKNOWN,
    type CredentialTarget,
    type LegacyCredentialTarget,
    type DelegatedCredentialProvider,
    type DelegatedCredentialRegistry,
} from "./identity-credential-provider.js";

export const IDENTITY_TOKEN_RESOURCES_ENV = "PILOTSWARM_IDENTITY_TOKEN_RESOURCES";
export const IDENTITY_TOKEN_RESOURCE_UNKNOWN = "IDENTITY_TOKEN_RESOURCE_UNKNOWN";
export const IDENTITY_TOKEN_RESOURCE_INVALID = "IDENTITY_TOKEN_RESOURCE_INVALID";

export interface IdentityTokenResource {
    key: string;
    displayName: string;
    /** The registered provider that owns this target. */
    provider: string;
    /** The provider's canonical name for the target. Opaque to core. */
    resource: string;
    /** What the browser asks the provider for. Opaque to core. */
    scope: string;
    audiences: string[];
    /** Provider-defined request fields. Opaque to core. */
    request: Record<string, unknown>;
    credentialBrowser?: NonNullable<DelegatedCredentialProvider["browser"]>;
    /** Exact hostnames a relayed call may reach with this target's credential. Empty: no relay call is sent. */
    hosts: string[];
}

export type IdentityTokenResources = Record<string, IdentityTokenResource>;

export interface IdentityTokenResourceOptions {
    providers?: DelegatedCredentialRegistry;
}

function invalid(message: string): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_RESOURCE_INVALID, 500);
}

const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function hostsOf(key: string, value: unknown): string[] {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some((h) => typeof h !== "string" || !HOST_PATTERN.test(h))) {
        throw invalid(`Identity token resource "${key}" has hosts that are not valid: each must be an exact lowercase hostname.`);
    }
    return [...new Set(value as string[])];
}

function validate(key: string, value: Record<string, unknown>, providers: DelegatedCredentialRegistry): IdentityTokenResource {
    if (!KEY_PATTERN.test(key)) throw invalid(`Identity token resource "${key}" is not valid.`);
    const providerId = typeof value.provider === "string" ? value.provider.trim() : "";
    if (!providerId) throw invalid(`Identity token resource "${key}" needs a provider.`);
    if (!providers.has(providerId)) {
        throw new IdentitySessionError(`Identity token resource "${key}" names a provider that is not registered.`, IDENTITY_TOKEN_PROVIDER_UNKNOWN, 500);
    }
    const hosts = hostsOf(key, value.hosts);
    const { hosts: _hosts, ...targetValue } = value;
    const resolved = providers.get(providerId).resolveTarget(key, targetValue);
    return {
        key,
        displayName: String(value.displayName ?? "").trim() || key,
        provider: providerId,
        resource: resolved.resource,
        scope: resolved.scope,
        audiences: [...resolved.audiences],
        request: Object.freeze({ ...resolved.request }) as Record<string, unknown>,
        ...(providers.get(providerId).browser ? { credentialBrowser: providers.get(providerId).browser } : {}),
        hosts: Object.freeze(hosts) as string[],
    };
}

/** The target a provider sees for a configured resource. */
export function credentialTargetOf(resource: IdentityTokenResource, hosts: string[] = []): CredentialTarget {
    return { provider: resource.provider, key: resource.key, request: { ...resource.request }, hosts: [...hosts] };
}

/** The target a metadata-free legacy value is checked against: the configured resource, audiences and hosts. */
export function legacyCredentialTargetOf(resource: IdentityTokenResource): LegacyCredentialTarget {
    return {
        ...credentialTargetOf(resource, resource.hosts ?? []),
        resource: resource.resource,
        audiences: [...(resource.audiences ?? [])],
    };
}

function canonicalProviderValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalProviderValue);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, entry]) => [key, canonicalProviderValue(entry)]));
    }
    return value;
}

/**
 * Stable, non-secret approval binding for a provider-owned target, including where its credential may be sent: the
 * audiences a tool may name and the hosts a relayed call may reach.
 */
export function identityTokenTargetBinding(resource: IdentityTokenResource): string {
    const sorted = (values: unknown) => [...new Set(Array.isArray(values) ? values.map(String) : [])].sort();
    const value = canonicalProviderValue([
        resource.provider,
        resource.key,
        resource.resource,
        resource.scope,
        resource.request,
        sorted(resource.audiences),
        sorted(resource.hosts),
    ]);
    return crypto.createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

export function resolveIdentityTokenResources(
    env: Record<string, string | undefined> | null | undefined,
    options: IdentityTokenResourceOptions = {},
): IdentityTokenResources {
    const providers = options.providers ?? delegatedCredentialProviders;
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
    for (const [key, value] of Object.entries(merged)) out[key] = validate(key, value, providers);
    const owners = new Map<string, IdentityTokenResource>();
    for (const resource of Object.values(out)) {
        for (const audience of [resource.resource, ...resource.audiences]) {
            const existing = owners.get(audience);
            if (existing && (existing.key !== resource.key || existing.provider !== resource.provider)) {
                throw invalid(`Identity token audience "${audience}" is configured by more than one resource/provider.`);
            }
            owners.set(audience, resource);
        }
    }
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
    const found = want ? Object.values(resources ?? {}).filter((r) => r.resource === want || r.audiences.includes(want)) : [];
    if (found.length !== 1) throw new IdentitySessionError("No unique user token resource is configured for this audience.", IDENTITY_TOKEN_RESOURCE_UNKNOWN, 400);
    return found[0];
}
