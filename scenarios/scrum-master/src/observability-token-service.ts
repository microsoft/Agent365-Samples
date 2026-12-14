// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// App-only token for A365 observability export over the S2S route. Workload auth
// (agentic user for Graph / MCP) is unchanged; only the telemetry credential differs.
//   Step 1: the agent's hosting connection (the blueprint credential) issues an FMI assertion
//           for the exporting agent identity: getAgenticApplicationToken(tenantId, agentId).
//   Step 2: the agent identity exchanges that assertion (client_credentials) for an app-only
//           Observability API token. The S2S route rejects delegated (scp) tokens.
import type { AuthProvider } from '@microsoft/agents-hosting';

const OBS_SCOPE = 'api://9b975845-388f-4429-889e-eab1ef63949c/.default';
const OBS_AUDIENCES = new Set(['api://9b975845-388f-4429-889e-eab1ef63949c', '9b975845-388f-4429-889e-eab1ef63949c']);
const REFRESH_SKEW_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Returns the agent's hosting connection; called lazily because the adapter is created after observability init. */
export type ConnectionProvider = () => AuthProvider;

type CachedToken = { token: string; expiresAt: number };

/** Export is opt-in so local and Playground runs never send telemetry by accident. */
export function isObservabilityExportEnabled(): boolean {
    return ['true', '1', 'yes', 'on'].includes(
        process.env.ENABLE_A365_OBSERVABILITY_EXPORTER?.trim().toLowerCase() ?? '',
    );
}

function decodeClaims(token: string): Record<string, unknown> {
    try {
        const parts = token.split('.');
        if (parts.length !== 3 || parts.some(part => !part)) throw new Error();
        const claims: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw new Error();
        return claims as Record<string, unknown>;
    } catch {
        throw new Error('Observability token is not a JWT.');
    }
}

export function createAppTokenResolver(getProvider: ConnectionProvider) {
    const cache = new Map<string, CachedToken>();
    const pending = new Map<string, Promise<string>>();
    const failedUntil = new Map<string, number>();

    const acquire = async (agentId: string, tenantId: string): Promise<string> => {
        const assertion = await getProvider().getAgenticApplicationToken(tenantId, agentId);
        const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: agentId,
                client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
                client_assertion: assertion,
                scope: OBS_SCOPE,
            }).toString(),
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
        });
        // Never log the response body: it can echo request details.
        if (!response.ok) throw new Error(`Observability token request failed (HTTP ${response.status}).`);
        const body = (await response.json()) as { access_token?: string; token_type?: string; expires_in?: number };
        const token = body.access_token;
        if (!token || body.token_type?.toLowerCase() !== 'bearer') throw new Error('Expected an observability bearer token.');

        const claims = decodeClaims(token);
        const roles = claims.roles;
        const appRoles = Array.isArray(roles) && roles.length > 0 && roles.every(role => typeof role === 'string' && role.length > 0);
        const rolelessApp = typeof claims.oid === 'string' && !!claims.oid && claims.oid === claims.sub;
        if ('scp' in claims || !(claims.idtyp === 'app' || (claims.idtyp === undefined && (appRoles || rolelessApp)))) {
            throw new Error('Observability S2S export requires an app-only token.');
        }
        const clients = [claims.azp, claims.appid].filter(value => value !== undefined);
        if (!clients.length || clients.some(client => client !== agentId) || claims.tid !== tenantId) {
            throw new Error('Observability token client or tenant does not match the exporting agent.');
        }
        if (!OBS_AUDIENCES.has(String(claims.aud ?? ''))) {
            throw new Error('Observability token audience does not match the Observability API.');
        }
        const exp = claims.exp;
        const expiresAt = typeof exp === 'number' ? exp * 1000 : Date.now() + (body.expires_in ?? 0) * 1000;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + REFRESH_SKEW_MS) {
            throw new Error('Observability token is expired or has no usable expiry.');
        }
        cache.set(`${tenantId}:${agentId}`, { token, expiresAt });
        return token;
    };

    // Wired as a365.tokenResolver. The exporter calls it for every export batch, so serve from
    // the cache and share one in-flight request per agent identity.
    return async (agentId: string, tenantId: string, scopes?: string[]): Promise<string> => {
        if (!UUID.test(agentId) || !UUID.test(tenantId)) throw new Error('Invalid observability export identity.');
        if (scopes && (scopes.length !== 1 || scopes[0] !== OBS_SCOPE)) {
            throw new Error('Observability export requires the OBS application scope.');
        }
        agentId = agentId.toLowerCase();
        tenantId = tenantId.toLowerCase();
        const key = `${tenantId}:${agentId}`;
        const cached = cache.get(key);
        if (cached && Date.now() < cached.expiresAt - REFRESH_SKEW_MS) return cached.token;
        const retryAfter = failedUntil.get(key);
        if (retryAfter && Date.now() < retryAfter) throw new Error('Observability token acquisition is in backoff.');
        let inFlight = pending.get(key);
        if (!inFlight) {
            inFlight = acquire(agentId, tenantId).finally(() => pending.delete(key));
            pending.set(key, inFlight);
        }
        try {
            const token = await inFlight;
            failedUntil.delete(key);
            return token;
        } catch (err) {
            failedUntil.set(key, Date.now() + FAILURE_BACKOFF_MS);
            throw err;
        }
    };
}
