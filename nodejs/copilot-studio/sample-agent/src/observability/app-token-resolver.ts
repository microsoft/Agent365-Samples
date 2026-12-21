// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// A365 Observability — best-effort instrumentation (verify against official sample)
import type { AuthProvider } from '@microsoft/agents-hosting';

const resource = '9b975845-388f-4429-889e-eab1ef63949c';
const refreshSkewMs = 5 * 60_000;
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ConnectionProvider = () => Pick<AuthProvider, 'getAgenticApplicationToken'>;

export function createAppTokenResolver(getProvider: ConnectionProvider) {
  const cache = new Map<string, { token: string; expiresAt: number }>();
  const pending = new Map<string, Promise<string>>();

  async function acquire(agentId: string, tenantId: string, key: string): Promise<string> {
    const assertion = await getProvider().getAgenticApplicationToken(tenantId, agentId);
    const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: agentId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
        scope: `api://${resource}/.default`,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Observability token request failed (HTTP ${response.status}).`);
    }
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('access_token' in body) || typeof body.access_token !== 'string') {
      throw new Error('Observability token response is missing an access token.');
    }
    const token = body.access_token;
    const payload = token.split('.')[1];
    if (!payload) throw new Error('Observability token is not a JWT.');
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!claims || typeof claims !== 'object' || 'scp' in claims) {
      throw new Error('Observability requires an app-only token, not a delegated token.');
    }
    const client = 'azp' in claims ? claims.azp : 'appid' in claims ? claims.appid : undefined;
    if (typeof client !== 'string' || client.toLowerCase() !== agentId.toLowerCase()
      || !('tid' in claims) || typeof claims.tid !== 'string' || claims.tid.toLowerCase() !== tenantId.toLowerCase()) {
      throw new Error('Observability token does not match the exporting agent and tenant.');
    }
    if (!('aud' in claims) || ![resource, `api://${resource}`].includes(String(claims.aud))) {
      throw new Error('Observability token has the wrong audience.');
    }
    if (!('exp' in claims) || typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) {
      throw new Error('Observability token is expired or has no expiry.');
    }
    cache.set(key, { token, expiresAt: claims.exp * 1000 });
    return token;
  }

  return async (agentId: string, tenantId: string): Promise<string> => {
    if (!guid.test(agentId) || !guid.test(tenantId)) {
      throw new Error('Observability requires valid runtime agent and tenant identities.');
    }
    const key = `${tenantId}:${agentId}`.toLowerCase();
    const cached = cache.get(key);
    if (cached && Date.now() < cached.expiresAt - refreshSkewMs) return cached.token;
    let request = pending.get(key);
    if (!request) {
      request = acquire(agentId, tenantId, key).finally(() => pending.delete(key));
      pending.set(key, request);
    }
    return request;
  };
}
