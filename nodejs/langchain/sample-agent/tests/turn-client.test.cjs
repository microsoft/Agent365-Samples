// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { McpToolRegistrationService } = require('@microsoft/agents-a365-tooling-extensions-langchain');
const { NotificationType } = require('@microsoft/agents-a365-notifications');

process.env.OPENAI_API_KEY = 'offline-test-key';
process.env.agentic_scopes = 'api://offline/.default';
const { agentApplication } = require('../dist/agent');
const service = McpToolRegistrationService.prototype;

for (const [kind, failOn] of [['chat', 0], ['email', 0], ['email', 2]]) {
  test(`${kind} closes its registered agent after ${failOn ? 'failed' : 'successful'} inference`, async t => {
    const events = [];
    const registered = {
      async invoke() {
        events.push('invoke');
        if (events.length === failOn) throw new Error('offline inference failure');
        return { messages: [{ content: 'offline response' }] };
      },
    };
    t.mock.method(service, 'addToolServersToAgent', async () => registered);
    t.mock.method(service, 'closeToolServers', async agent => {
      assert.equal(agent, registered);
      await new Promise(resolve => setImmediate(resolve));
      events.push('closed');
    });
    const sent = [];
    const context = {
      activity: { type: 'message', text: 'hello', from: { id: 'user' }, recipient: { id: 'agent' },
        conversation: { id: 'conversation' } },
      async sendActivity(activity) { sent.push(activity); },
    };
    if (kind === 'email') {
      await agentApplication.handleAgentNotificationActivity(context, {}, {
        notificationType: NotificationType.EmailNotification,
        emailNotification: { id: 'email', conversationId: 'conversation' },
      });
      assert.deepEqual(events, ['invoke', 'invoke', 'closed']);
      assert.match(sent.at(-1).entities[0].htmlBody, failOn ? /Unable to process/ : /offline response/);
    } else {
      await agentApplication.handleAgentMessageActivity(context, {});
      assert.deepEqual(events, ['invoke', 'closed']);
      assert.equal(sent.at(-1), 'offline response');
    }
  });
}
