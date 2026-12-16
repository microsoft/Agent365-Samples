// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createAppTokenResolver } = require("../dist/observability/app-token-resolver");

const agentId = "11111111-1111-4111-8111-111111111111";
const tenantId = "22222222-2222-4222-8222-222222222222";
const resource = "9b975845-388f-4429-889e-eab1ef63949c";
const jwt = (overrides = {}) =>
  `header.${Buffer.from(JSON.stringify({
    azp: agentId,
    tid: tenantId,
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  })).toString("base64url")}.signature`;

test("FMI resolver coalesces requests and caches only the matching app-only token", async (t) => {
  let assertions = 0;
  let exchanges = 0;
  const accessToken = jwt();
  const resolver = createAppTokenResolver(() => ({
    async getAgenticApplicationToken(tenant, agent) {
      assert.equal(tenant, tenantId);
      assert.equal(agent, agentId);
      assertions++;
      return "hosting-assertion";
    },
  }));
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    exchanges++;
    const form = options.body;
    assert.equal(form.get("client_assertion"), "hosting-assertion");
    assert.equal(form.get("client_id"), agentId);
    assert.equal(form.get("grant_type"), "client_credentials");
    assert.equal(form.get("scope"), `api://${resource}/.default`);
    return Response.json({ access_token: accessToken });
  });
  assert.deepEqual(await Promise.all([
    resolver(agentId, tenantId),
    resolver(agentId, tenantId),
  ]), [accessToken, accessToken]);
  assert.equal(await resolver(agentId, tenantId), accessToken);
  assert.equal(assertions, 1);
  assert.equal(exchanges, 1);
});

test("resolver rejects delegated, mismatched and expired tokens without caching failures", async (t) => {
  const invalid = [
    { scp: "" },
    { azp: tenantId },
    { tid: agentId },
    { aud: "https://graph.microsoft.com" },
    { exp: 0 },
    { exp: "invalid" },
  ];
  let exchanges = 0;
  const validToken = jwt();
  const resolver = createAppTokenResolver(() => ({
    async getAgenticApplicationToken() { return "assertion"; },
  }));
  t.mock.method(globalThis, "fetch", async () => {
    const token = exchanges < invalid.length ? jwt(invalid[exchanges]) : validToken;
    exchanges++;
    return Response.json({ access_token: token });
  });
  for (const _ of invalid) {
    await assert.rejects(resolver(agentId, tenantId), /Observability/);
  }
  assert.equal(await resolver(agentId, tenantId), validToken);
  assert.equal(exchanges, invalid.length + 1);
});

test("resolver refreshes tokens near expiry and never includes token response bodies in errors", async (t) => {
  let exchanges = 0;
  const resolver = createAppTokenResolver(() => ({
    async getAgenticApplicationToken() { return "assertion"; },
  }));
  t.mock.method(globalThis, "fetch", async () => {
    exchanges++;
    if (exchanges === 1) {
      return Response.json({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 60 }) });
    }
    return new Response("sensitive-response-body", { status: 403 });
  });
  await resolver(agentId, tenantId);
  await assert.rejects(resolver(agentId, tenantId), {
    message: "Observability token request failed (HTTP 403).",
  });
  assert.equal(exchanges, 2);
  await assert.rejects(resolver("not-an-agent-id", tenantId), /valid runtime agent/);
  assert.equal(exchanges, 2);
});
