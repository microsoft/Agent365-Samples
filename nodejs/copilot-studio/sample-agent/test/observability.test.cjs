// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const agentId = '11111111-1111-4111-8111-111111111111';
const tenantId = '22222222-2222-4222-8222-222222222222';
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

test('turn identity supports the upstream dedicated single-instance configuration', (t) => {
  const { getTurnTelemetry } = require('../dist/observability/turn');
  const originalAgent = process.env.AGENT365_OBS_AGENT_ID;
  const originalTenant = process.env.AGENT365_OBS_TENANT_ID;
  t.after(() => {
    if (originalAgent === undefined) delete process.env.AGENT365_OBS_AGENT_ID;
    else process.env.AGENT365_OBS_AGENT_ID = originalAgent;
    if (originalTenant === undefined) delete process.env.AGENT365_OBS_TENANT_ID;
    else process.env.AGENT365_OBS_TENANT_ID = originalTenant;
  });
  process.env.AGENT365_OBS_AGENT_ID = agentId;
  process.env.AGENT365_OBS_TENANT_ID = tenantId;
  const result = getTurnTelemetry({
    activity: { recipient: {}, from: { id: 'channel-caller' }, conversation: { id: 'test' } },
  }, 'test');
  assert.equal(result.agent.agentId, agentId);
  assert.equal(result.agent.tenantId, tenantId);
  assert.equal(result.user.userId, 'channel-caller');
});

test('turn scopes start inside baggage and dispose on downstream failure', async (t) => {
  const sdk = require('@microsoft/opentelemetry');
  const { traceAgentTurn } = require('../dist/observability/turn');
  let baggageActive = false;
  let disposed = 0;
  let recordedError;
  t.mock.method(sdk.BaggageBuilder.prototype, 'build', () => ({
        async run(action) {
          baggageActive = true;
          try { return await action(); } finally { baggageActive = false; }
        },
        dispose() { disposed++; },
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
  t.mock.method(sdk.BaggageBuilder.prototype, 'build', () => ({
        async run(action) { events.push('baggage'); return action(); },
        dispose() { events.push('dispose baggage'); },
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
