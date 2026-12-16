// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// A365 Observability — best-effort instrumentation (verify against official sample)

import type { AuthProvider } from "@microsoft/agents-hosting";

const OBSERVABILITY_RESOURCE = "9b975845-388f-4429-889e-eab1ef63949c";
const REFRESH_SKEW_MS = 5 * 60_000;
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export type ConnectionProvider = () => Pick<
  AuthProvider,
  "getAgenticApplicationToken"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenClaims(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Observability token is not a JWT.");
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new Error("Observability token contains an invalid JWT payload.");
  }
  if (!isRecord(claims)) {
    throw new Error("Observability token contains invalid claims.");
  }
  return claims;
}

export function createAppTokenResolver(getConnection: ConnectionProvider) {
  const cache = new Map<string, { token: string; expiresAt: number }>();
  const pending = new Map<string, Promise<string>>();

  async function acquire(agentId: string, tenantId: string): Promise<string> {
    const assertion = await getConnection().getAgenticApplicationToken(
      tenantId,
      agentId,
    );
    if (!assertion) {
      throw new Error("Hosting connection returned no agent identity assertion.");
    }

    const response = await fetch(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: agentId,
          client_assertion_type:
            "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: assertion,
          scope: `api://${OBSERVABILITY_RESOURCE}/.default`,
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Observability token request failed (HTTP ${response.status}).`,
      );
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body["access_token"] !== "string") {
      throw new Error("Observability token response has no access_token.");
    }

    const token = body["access_token"];
    const claims = tokenClaims(token);
    if ("scp" in claims) {
      throw new Error("Observability requires an app-only token, not delegated scopes.");
    }
    const principal = claims["azp"] ?? claims["appid"];
    if (
      typeof principal !== "string" ||
      principal.toLowerCase() !== agentId.toLowerCase() ||
      typeof claims["tid"] !== "string" ||
      claims["tid"].toLowerCase() !== tenantId.toLowerCase()
    ) {
      throw new Error("Observability token identity does not match the exporting agent.");
    }
    if (
      claims["aud"] !== OBSERVABILITY_RESOURCE &&
      claims["aud"] !== `api://${OBSERVABILITY_RESOURCE}`
    ) {
      throw new Error("Observability token has the wrong audience.");
    }
    const expiry = claims["exp"];
    if (typeof expiry !== "number" || !Number.isFinite(expiry) || expiry * 1000 <= Date.now()) {
      throw new Error("Observability token is expired or has no valid expiry.");
    }
    cache.set(`${tenantId}:${agentId}`.toLowerCase(), {
      token,
      expiresAt: expiry * 1000,
    });
    return token;
  }

  return async (agentId: string, tenantId: string): Promise<string> => {
    if (!GUID.test(agentId) || !GUID.test(tenantId)) {
      throw new Error("Observability requires a valid runtime agent and tenant identity.");
    }
    const key = `${tenantId}:${agentId}`.toLowerCase();
    const cached = cache.get(key);
    if (cached && Date.now() < cached.expiresAt - REFRESH_SKEW_MS) {
      return cached.token;
    }
    let request = pending.get(key);
    if (!request) {
      request = acquire(agentId, tenantId).finally(() => pending.delete(key));
      pending.set(key, request);
    }
    return request;
  };
}
