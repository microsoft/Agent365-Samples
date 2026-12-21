// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAppTokenResolver } = require('../dist/observability/app-token-resolver');

const agentId = '11111111-1111-4111-8111-111111111111';
const tenantId = '22222222-2222-4222-8222-222222222222';
const audience = '9b975845-388f-4429-889e-eab1ef63949c';
const claims = (extra = {}) => ({
  azp: agentId, tid: tenantId, aud: audience,
  exp: Math.floor(Date.now() / 1000) + 3600, ...extra,
});
const jwt = (body) => `header.${Buffer.from(JSON.stringify(body)).toString('base64url')}.signature`;

test('resolver uses the hosting FMI assertion and coalesces/caches requests', async (t) => {
  let acquisitions = 0;
  const token = jwt(claims());
  const resolver = createAppTokenResolver(() => ({
    async getAgenticApplicationToken(tenant, agent) {
      assert.equal(tenant, tenantId);
      assert.equal(agent, agentId);
      acquisitions++;
      return 'test-assertion';
    },
  }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
    assert.equal(options.body.get('client_assertion'), 'test-assertion');
    assert.equal(options.body.get('client_id'), agentId);
    assert.equal(options.body.get('grant_type'), 'client_credentials');
    assert.equal(options.body.get('scope'), `api://${audience}/.default`);
    return Response.json({ access_token: token });
  });
  assert.deepEqual(await Promise.all([resolver(agentId, tenantId), resolver(agentId, tenantId)]), [token, token]);
  assert.equal(await resolver(agentId, tenantId), token);
  assert.equal(acquisitions, 1);
});

for (const [label, invalid] of [
  ['delegated token', { scp: 'OtelWrite' }],
  ['wrong principal', { azp: tenantId }],
  ['wrong tenant', { tid: agentId }],
  ['wrong audience', { aud: 'other-api' }],
  ['expired token', { exp: 1 }],
]) {
  test(`resolver rejects ${label} and retries without caching the failure`, async (t) => {
    let attempts = 0;
    const validToken = jwt(claims());
    const resolver = createAppTokenResolver(() => ({ async getAgenticApplicationToken() { return 'assertion'; } }));
    t.mock.method(globalThis, 'fetch', async () => {
      attempts++;
      return Response.json({ access_token: attempts === 1 ? jwt(claims(invalid)) : validToken });
    });
    await assert.rejects(resolver(agentId, tenantId), /Observability/);
    assert.equal(await resolver(agentId, tenantId), validToken);
    assert.equal(attempts, 2);
  });
}

test('token HTTP errors never include the response body and do not cache failures', async (t) => {
  const resolver = createAppTokenResolver(() => ({ async getAgenticApplicationToken() { return 'assertion'; } }));
  t.mock.method(globalThis, 'fetch', async () => new Response('private-response-details', { status: 403 }));
  await assert.rejects(resolver(agentId, tenantId), { message: 'Observability token request failed (HTTP 403).' });
});

test('invalid identities are rejected before contacting the provider', async () => {
  const resolver = createAppTokenResolver(() => { throw new Error('must not be called'); });
  await assert.rejects(resolver('../invalid', tenantId), /valid runtime agent/);
});

test('runtime identity and human caller are distinct from blueprint and agent user', () => {
  const { getTurnTelemetry } = require('../dist/observability/turn');
  const context = {
    activity: {
      id: 'activity-1', channelId: 'msteams',
      recipient: {
        agenticAppId: agentId, tenantId,
        agenticAppBlueprintId: '33333333-3333-4333-8333-333333333333',
        agenticUserId: '44444444-4444-4444-8444-444444444444',
      },
      from: { aadObjectId: '55555555-5555-4555-8555-555555555555' },
      conversation: { id: 'conversation-1' },
    },
  };
  const result = getTurnTelemetry(context, 'test');
  assert.equal(result.agent.agentId, agentId);
  assert.equal(result.user.userId, context.activity.from.aadObjectId);
  assert.equal(result.agent.agentAUID, context.activity.recipient.agenticUserId);
  assert.equal(result.request.conversationId, 'conversation-1');
  assert.equal(result.request.channel.name, 'msteams');
});

test('missing runtime identity never falls back to the blueprint', (t) => {
  const { getTurnTelemetry } = require('../dist/observability/turn');
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  assert.equal(getTurnTelemetry({ activity: { recipient: {} } }, 'test'), undefined);
  assert.equal(getTurnTelemetry({
    activity: { recipient: { agenticAppId: agentId, agenticAppBlueprintId: agentId, tenantId } },
  }, 'test'), undefined);
  assert.equal(warnings.length, 2);
});

test('turn scopes start inside baggage and dispose on downstream failure', async (t) => {
  const sdk = require('@microsoft/opentelemetry');
  const { traceAgentTurn } = require('../dist/observability/turn');
  let baggageActive = false;
  let disposed = 0;
  let recordedError;
  t.mock.method(sdk.BaggageBuilderUtils, 'fromTurnContext', () => ({
    sessionDescription() { return this; },
    build() {
      return {
        async run(action) {
          baggageActive = true;
          try { return await action(); } finally { baggageActive = false; }
        },
        dispose() { disposed++; },
      };
    },
  }));
  t.mock.method(sdk.InvokeAgentScope, 'start', () => {
    assert.equal(baggageActive, true);
    return {
      withActiveSpanAsync: (action) => action(),
      recordInputMessages() {},
      recordError(error) { recordedError = error; },
      dispose() { disposed++; },
    };
  });
  const failure = new Error('downstream failed');
  await assert.rejects(traceAgentTurn({
    activity: { recipient: { agenticAppId: agentId, tenantId }, conversation: { id: 'test' }, channelId: 'msteams' },
  }, 'test', async () => { throw failure; }), failure);
  assert.equal(recordedError, failure);
  assert.equal(disposed, 2);
});

test('successful turns capture the final reply and dispose all three scopes', async (t) => {
  const sdk = require('@microsoft/opentelemetry');
  const { traceAgentTurn } = require('../dist/observability/turn');
  const events = [];
  t.mock.method(sdk.BaggageBuilderUtils, 'fromTurnContext', () => ({
    sessionDescription() { return this; },
    build() {
      return {
        async run(action) { events.push('baggage'); return action(); },
        dispose() { events.push('dispose baggage'); },
      };
    },
  }));
  t.mock.method(sdk.InvokeAgentScope, 'start', (_request, _details, agent, caller) => {
    assert.equal(events.at(-1), 'baggage');
    assert.equal(agent.agentId, agentId);
    assert.equal(caller.userDetails.userId, 'human-caller');
    return {
      withActiveSpanAsync: (action) => action(),
      recordInputMessages(messages) { assert.deepEqual(messages, ['question']); },
      recordOutputMessages(messages) { assert.deepEqual(messages, ['final reply']); },
      dispose() { events.push('dispose invoke'); },
    };
  });
  t.mock.method(sdk.OutputScope, 'start', (_request, response) => {
    assert.equal(events.at(-1), 'reply sent');
    assert.deepEqual(response.messages, ['final reply']);
    return { dispose() { events.push('dispose output'); } };
  });
  await traceAgentTurn({
    activity: {
      recipient: { agenticAppId: agentId, tenantId }, from: { aadObjectId: 'human-caller' },
      conversation: { id: 'test' }, channelId: 'msteams',
    },
  }, 'question', async () => { events.push('reply sent'); return 'final reply'; });
  assert.deepEqual(events, ['baggage', 'reply sent', 'dispose output', 'dispose invoke', 'dispose baggage']);
});
