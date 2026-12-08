// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const { test, after } = require('node:test');
for (const name of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2']) {
  process.env[name] = 'false';
}
process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'false';
const outboundAttempts = [];
const socket = require('node:net').Socket.prototype;
const originalConnect = socket.connect;
socket.connect = function () {
  outboundAttempts.push('socket');
  throw new Error('Unexpected outbound connection in offline tests');
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  outboundAttempts.push('fetch');
  throw new Error('Unexpected outbound fetch in offline tests');
};
after(() => {
  socket.connect = originalConnect;
  globalThis.fetch = originalFetch;
  assert.deepEqual(outboundAttempts, [], 'the suite must not attempt external connections');
});
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const readSource = name => fs.readFileSync(path.join(root, 'src', name), 'utf8');

function loadFunctions(names, globals = {}) {
  const tree = ts.createSourceFile('client.ts', readSource('client.ts'), ts.ScriptTarget.Latest, true);
  const functions = tree.statements.filter(node =>
    ts.isFunctionDeclaration(node) && names.includes(node.name.text));
  assert.equal(functions.length, names.length);
  const code = ts.transpileModule(functions.map(node => node.getText(tree)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const context = vm.createContext({ URL, process: { env: {} }, console: { log() {} }, ...globals });
  vm.runInContext(code, context);
  return context;
}

function loadModule(name, mocks = {}) {
  const filename = path.join(root, 'src', name);
  const compiled = ts.transpileModule(readSource(name), {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const realRequire = loaded.require.bind(loaded);
  loaded.require = id => Object.hasOwn(mocks, id) ? mocks[id] : realRequire(id);
  loaded._compile(compiled, filename);
  return loaded.exports;
}

test('Foundry routing matches only a complete v1 path segment and uses one credential', () => {
  class Model {
    constructor(options) { this.options = options; }
  }
  class AzureModel extends Model {}
  const env = {
    AZURE_OPENAI_API_KEY: 'offline-key',
    AZURE_OPENAI_DEPLOYMENT: 'offline-model',
  };
  const context = loadFunctions(['createChatModel'], {
    process: { env }, ChatOpenAI: Model, AzureChatOpenAI: AzureModel,
  });
  for (const [endpoint, expected] of [
    ['https://foundry.example/openai/v1', 'https://foundry.example/openai/v1'],
    ['https://foundry.example/openai/v1/chat/completions?x=1', 'https://foundry.example/openai/v1'],
    ['https://v1-prod.example/v10/openai/v1/', 'https://v1-prod.example/v10/openai/v1'],
    ['https://foundry.example/api/projects/v1/openai/v1', 'https://foundry.example/api/projects/v1/openai/v1'],
    ['https://foundry.example/api/projects/v1/openai/v1/chat/completions', 'https://foundry.example/api/projects/v1/openai/v1'],
    ['https://foundry.example/api/projects/openai/v1/openai/v1/responses', 'https://foundry.example/api/projects/openai/v1/openai/v1'],
  ]) {
    env.AZURE_OPENAI_ENDPOINT = endpoint;
    const model = context.createChatModel();
    assert.ok(!(model instanceof AzureModel));
    assert.equal(model.options.configuration.baseURL, expected);
    assert.equal(model.options.apiKey, 'offline-key');
    assert.equal(model.options.openAIApiKey, undefined);
    assert.equal(model.options.configuration.apiKey, undefined);
    assert.equal(model.options.configuration.defaultHeaders, undefined);
    assert.equal(model.options.temperature, undefined);
  }
  for (const endpoint of [
    'https://v1-prod.openai.azure.com',
    'https://azure.example/openai/v10',
    'https://azure.example/openai/v1beta',
    'https://azure.example/path?next=/v1',
  ]) {
    env.AZURE_OPENAI_ENDPOINT = endpoint;
    assert.ok(context.createChatModel() instanceof AzureModel);
  }
  env.AZURE_OPENAI_ENDPOINT = 'not-a-url/v1';
  assert.throws(() => context.createChatModel(), /Invalid URL/);
});

test('tool failure logging never reads or logs successful or failed mailbox content', () => {
  const errors = [];
  const context = loadFunctions(['logToolFailures'], {
    console: { error: (...args) => errors.push(args.join(' ')) },
  });
  for (const content of ['Invoice 401', '403 forbidden', 'unauthorized confidential billing details']) {
    context.logToolFailures([{ type: 'tool', status: 'success', content }]);
  }
  assert.deepEqual(errors, []);
  context.logToolFailures([{
    _getType: () => 'tool',
    status: 'error',
    get content() { throw new Error('Tool response bodies must not be accessed'); },
  }]);
  assert.deepEqual(errors, ['MCP tool call failed (status=error).']);
});

test('bearer-only discovery diagnostics use the registration credential', async () => {
  let credential;
  const context = loadFunctions(['logToolServerDiagnostics'], {
    process: { env: { BEARER_TOKEN: 'offline-bearer' } },
    McpToolServerConfigurationService: class {
      async listToolServers(turn, auth, handler, token) {
        credential = token;
        return [];
      }
    },
  });
  await context.logToolServerDiagnostics({}, {}, 'agentic');
  assert.equal(credential, 'offline-bearer');
});

test('Foundry requests send only bearer authentication and no api-version', async () => {
  const { ChatOpenAI, AzureChatOpenAI } = require('@langchain/openai');
  const requests = [];
  class OfflineChatOpenAI extends ChatOpenAI {
    constructor(options) {
      super({
        ...options,
        configuration: {
          ...options.configuration,
          fetch: async (url, init) => {
            requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
            return new Response(JSON.stringify({
              id: 'offline-completion', object: 'chat.completion', created: 0, model: 'offline-model',
              choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
            }), { headers: { 'Content-Type': 'application/json' } });
          },
        },
      });
    }
  }
  const context = loadFunctions(['createChatModel'], {
    ChatOpenAI: OfflineChatOpenAI,
    AzureChatOpenAI,
    process: { env: {
      AZURE_OPENAI_API_KEY: 'offline-key',
      AZURE_OPENAI_DEPLOYMENT: 'o3',
      AZURE_OPENAI_ENDPOINT: 'https://foundry.example/openai/v1/chat/completions',
    } },
  });
  await context.createChatModel().invoke('Offline test');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://foundry.example/openai/v1/chat/completions');
  assert.equal(requests[0].headers.get('authorization'), 'Bearer offline-key');
  assert.equal(requests[0].headers.has('api-key'), false);
  assert.equal(new URL(requests[0].url).searchParams.has('api-version'), false);
  assert.equal(requests[0].body.temperature, undefined);
});

test('agent details require both identities and never use an object ID as email', () => {
  const keys = [
    'AGENT365_OBS_AGENT_ID', 'AGENT365_OBS_TENANT_ID', 'agent365Observability__tenantId',
  ];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  keys.forEach(key => delete process.env[key]);
  try {
    const { buildAgentDetails } = loadModule('observability.ts');
    const recipient = {
      agenticAppId: '11111111-1111-1111-1111-111111111111',
      agenticUserId: 'agent@example.com',
      aadObjectId: '33333333-3333-3333-3333-333333333333',
      id: '28:opaque-channel-id',
    };
    const context = { activity: { recipient } };
    assert.equal(buildAgentDetails(context), null);
    recipient.tenantId = '22222222-2222-2222-2222-222222222222';
    const details = buildAgentDetails(context);
    assert.equal(details.agentId, recipient.agenticAppId);
    assert.equal(details.agentAUID, recipient.aadObjectId);
    assert.equal(buildAgentDetails(context).agentEmail, 'agent@example.com');
    recipient.agenticUserId = 'not-an-email';
    assert.equal(buildAgentDetails(context).agentEmail, '');
    delete recipient.agenticAppId;
    assert.equal(buildAgentDetails(context), null);
    process.env.AGENT365_OBS_AGENT_ID = '44444444-4444-4444-4444-444444444444';
    process.env.AGENT365_OBS_TENANT_ID = '55555555-5555-5555-5555-555555555555';
    assert.equal(buildAgentDetails({ activity: {} }).tenantId, process.env.AGENT365_OBS_TENANT_ID);
    const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
    for (const key of ['AGENT365_OBS_AGENT_ID', 'AGENT365_OBS_TENANT_ID']) {
      process.env[key] = example.match(new RegExp(`^${key}=(.*)$`, 'm'))[1].trim();
    }
    assert.equal(buildAgentDetails({ activity: {} }), null, 'template identities run untraced');
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('tool turns export per-request model spans, private payloads, and recoverable errors', async () => {
  const { trace, context } = require('@opentelemetry/api');
  const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
  const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
  const { BaseChatModel } = require('@langchain/core/language_models/chat_models');
  const { AIMessage } = require('@langchain/core/messages');
  const { createAgent, tool } = require('langchain');
  const { z } = require('zod');
  // Exercise real SDK scopes without loading the unrelated Azure networking distro.
  const sdkRoot = path.dirname(require.resolve('@microsoft/opentelemetry'));
  const telemetry = Object.assign({},
    ...['InvokeAgentScope', 'InferenceScope', 'ExecuteToolScope'].map(name =>
      require(path.join(sdkRoot, 'a365', 'scopes', `${name}.js`))),
    require(path.join(sdkRoot, 'a365', 'middleware', 'BaggageBuilder.js')),
    require(path.join(sdkRoot, 'a365', 'hosting', 'baggageBuilderUtils.js')),
    require(path.join(sdkRoot, 'a365', 'contracts.js')));
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const previousKey = process.env.OPENAI_API_KEY;
  const previousAzureKey = process.env.AZURE_OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'offline-test';
  delete process.env.AZURE_OPENAI_API_KEY;
  try {
    // Load the actual startup configuration, without opening a server or external exporter.
    const startup = ts.createSourceFile('index.ts', readSource('index.ts'), ts.ScriptTarget.Latest, true);
    const initialization = startup.statements.find(node =>
      ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(startup) === 'useMicrosoftOpenTelemetry');
    const configuration = initialization.expression.arguments[0].getText(startup);
    const options = vm.runInNewContext(`(${configuration})`, {
      enableConsoleExporters: false, createObservabilityTokenResolver: () => () => '',
    });
    assert.equal(options.instrumentationOptions.langchain.enabled, false);

    class OfflineModel extends BaseChatModel {
      _llmType() { return 'offline-review-test'; }
      bindTools() { return this; }
      async _generate(messages) {
        const hasToolResult = messages.some(message => message._getType() === 'tool');
        return {
          generations: [{
            text: hasToolResult ? 'Done' : '',
            message: new AIMessage(hasToolResult ? (structuredContent
              ? { content: [{ type: 'text', text: outputBlockText }] } : 'Done') : {
              content: '', tool_calls: [{ name: 'lookup', args: { query: sentinel }, id: 'call-1', type: 'tool_call' }],
            }),
          }],
        };
      }
    }
    let failTool = false;
    let returnedError = false;
    let structuredContent = false;
    const sentinel = 'SENTINEL_PRIVATE_MAILBOX_BODY';
    const inputBlockText = 'SENTINEL_INFERENCE_INPUT_BLOCK';
    const outputBlockText = 'SENTINEL_INFERENCE_OUTPUT_BLOCK';
    let observedToolResult;
    let middleware;
    const helpers = loadModule('observability.ts');
    const client = loadModule('client.ts', {
      '@microsoft/opentelemetry': telemetry,
      '@microsoft/agents-a365-tooling': { McpToolServerConfigurationService: class {} },
      '@langchain/openai': { ChatOpenAI: OfflineModel, AzureChatOpenAI: OfflineModel },
      '@microsoft/agents-a365-tooling-extensions-langchain': {
        McpToolRegistrationService: class {
          async addToolServersToAgent(agent) {
            middleware = agent.options.middleware[0];
            return createAgent({
              ...agent.options,
              tools: [tool(async () => {
                if (failTool) throw failTool;
                if (returnedError) return new (require('@langchain/core/messages').ToolMessage)({
                  content: sentinel, status: 'error', tool_call_id: 'call-1', name: 'lookup',
                });
                if (structuredContent) return new (require('@langchain/core/messages').ToolMessage)({
                  content: [{ type: 'text', text: inputBlockText }],
                  tool_call_id: 'call-1', name: 'lookup',
                });
                return sentinel;
              }, { name: 'lookup', description: 'Offline lookup', schema: z.object({ query: z.string() }) })],
            });
          }
        },
      },
      './observability': helpers,
    });
    const { A365Agent } = loadModule('agent.ts', {
      './client': client,
      './observability': helpers,
      '@microsoft/opentelemetry': telemetry,
      '@microsoft/agents-a365-notifications': {
        NotificationType: { EmailNotification: 'email' },
        createEmailResponseActivity: text => ({ text }),
      },
      '@microsoft/agents-hosting': {
        MemoryStorage: class {},
        AgentApplication: class {
          authorization = {};
          onActivity() {}
          onAgentNotification() {}
        },
      },
    });
    const sent = [];
    const turn = {
      activity: {
        type: 'message', text: 'Look it up', channelId: 'msteams',
        conversation: { id: 'offline-conversation' },
        from: { id: 'caller', aadObjectId: 'caller-object', name: 'Offline caller' },
        recipient: {
          agenticAppId: '11111111-1111-1111-1111-111111111111',
          tenantId: '22222222-2222-2222-2222-222222222222',
        },
      },
      sendActivity: async activity => { sent.push(activity); },
    };
    await new A365Agent().handleAgentMessageActivity(turn, {});
    await provider.forceFlush();
    assert.ok(sent.includes('Done'), 'the model and tool loop must complete');
    const spans = exporter.getFinishedSpans();
    const agents = spans.filter(span => span.attributes['gen_ai.operation.name'] === 'invoke_agent');
    const chats = spans.filter(span => span.attributes['gen_ai.operation.name']?.toLowerCase() === 'chat');
    const tools = spans.filter(span => span.attributes['gen_ai.operation.name'] === 'execute_tool');
    assert.equal(agents.length, 1, 'one invoke_agent span');
    assert.equal(chats.length, 2, 'one chat span per actual model request');
    assert.equal(tools.length, 1, `one tool span; captured: ${spans.map(span => span.name).join(', ')}`);
    assert.equal(tools[0].status.code, 1, 'successful tool outcome is recorded without payloads');
    assert.equal(chats[0].parentSpanContext.spanId, agents[0].spanContext().spanId);
    assert.equal(chats[1].parentSpanContext.spanId, agents[0].spanContext().spanId);
    assert.equal(tools[0].parentSpanContext.spanId, agents[0].spanContext().spanId);
    assert.ok(chats[0].endTime[0] < tools[0].startTime[0]
      || (chats[0].endTime[0] === tools[0].startTime[0] && chats[0].endTime[1] <= tools[0].startTime[1]));
    assert.ok(!JSON.stringify(spans.map(span => ({ attributes: span.attributes, events: span.events }))).includes(sentinel));
    assert.equal(tools[0].attributes['gen_ai.tool.call.arguments'], undefined);
    assert.ok(spans.every(span => span.spanContext().traceId === agents[0].spanContext().traceId));

    exporter.reset();
    failTool = new Error('Offline MCP failure');
    const recovered = await client.getClient({}, 'agentic', turn);
    assert.equal(await recovered.invokeInferenceScope('Try a failing tool'), 'Done');
    await provider.forceFlush();
    const failedTools = exporter.getFinishedSpans().filter(span =>
      span.attributes['gen_ai.operation.name'] === 'execute_tool');
    assert.equal(failedTools.length, 1);
    assert.equal(failedTools[0].status.code, 2, 'failed tool span is marked as an error');

    exporter.reset();
    failTool = 'string rejection';
    const stringClient = await client.getClient({}, 'agentic', turn);
    assert.equal(await stringClient.invokeInferenceScope('Recover from a string'), 'Done');
    await provider.forceFlush();
    assert.equal(exporter.getFinishedSpans().find(span =>
      span.attributes['gen_ai.operation.name'] === 'execute_tool').status.code, 2);

    exporter.reset();
    failTool = false;
    returnedError = true;
    const returnedErrorClient = await client.getClient({}, 'agentic', turn);
    assert.equal(await returnedErrorClient.invokeInferenceScope('Recover from an error message'), 'Done');
    await provider.forceFlush();
    assert.equal(exporter.getFinishedSpans().find(span =>
      span.attributes['gen_ai.operation.name'] === 'execute_tool').status.code, 2);
    assert.ok(!JSON.stringify(exporter.getFinishedSpans().map(span =>
      ({ attributes: span.attributes, events: span.events }))).includes(sentinel));
    returnedError = false;

    const structuredError = new (require('@langchain/core/messages').ToolMessage)({
      content: sentinel, status: 'error', name: 'unknown-tool', tool_call_id: 'unknown-call',
    });
    const tracedRequest = {
      toolCall: { id: 'unknown-call', name: 'unknown-tool', args: {} },
      runtime: { signal: new AbortController().signal },
    };
    assert.equal(await middleware.wrapToolCall(tracedRequest, async () => structuredError), structuredError);
    exporter.reset();
    const { GraphInterrupt: TracedInterrupt } = require('@langchain/langgraph');
    const tracedInterrupt = new TracedInterrupt([]);
    await assert.rejects(middleware.wrapToolCall(tracedRequest, async () => { throw tracedInterrupt; }),
      error => error === tracedInterrupt);
    await provider.forceFlush();
    assert.ok(exporter.getFinishedSpans().every(span => span.status.code !== 2),
      'graph control flow is not a tool failure');

    exporter.reset();
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'true';
    const captureClient = await client.getClient({}, 'agentic', turn);
    await captureClient.invokeInferenceScope('Explicit payload capture');
    await provider.forceFlush();
    assert.ok(JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes)).includes(sentinel));

    exporter.reset();
    structuredContent = true;
    await captureClient.invokeInferenceScope('Capture structured messages');
    await provider.forceFlush();
    const capturedChats = exporter.getFinishedSpans().filter(span =>
      span.attributes['gen_ai.operation.name']?.toLowerCase() === 'chat');
    assert.equal(capturedChats.length, 2);
    const inputMessages = JSON.stringify(capturedChats[1].attributes['gen_ai.input.messages']);
    const outputMessages = JSON.stringify(capturedChats[1].attributes['gen_ai.output.messages']);
    assert.ok(inputMessages?.includes(inputBlockText), 'inference input preserves tool content blocks');
    assert.ok(outputMessages?.includes(outputBlockText), 'inference output preserves AI content blocks');
    assert.ok(!inputMessages.includes('[object Object]'));
    assert.ok(!outputMessages.includes('[object Object]'));
    structuredContent = false;
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'false';

    const request = {
      toolCall: { id: 'failed-call', name: 'lookup', args: {} },
      runtime: { signal: new AbortController().signal },
    };
    const failure = new Error('Recoverable MCP failure');
    // Verify the same recovery path without telemetry identity.
    await client.getClient({}, 'agentic', { activity: {} });
    const savedAgent = process.env.AGENT365_OBS_AGENT_ID;
    delete process.env.AGENT365_OBS_AGENT_ID;
    try {
      observedToolResult = await middleware.wrapToolCall(request, async () => { throw failure; });
      assert.equal(observedToolResult.status, 'error');
      assert.equal(observedToolResult.tool_call_id, 'failed-call');
      assert.ok(observedToolResult.content.includes(failure.message));
      const { GraphInterrupt } = require('@langchain/langgraph');
      const interrupt = new GraphInterrupt([]);
      await assert.rejects(middleware.wrapToolCall(request, async () => { throw interrupt; }),
        error => error === interrupt);
      const abort = new Error('Cancelled');
      abort.name = 'AbortError';
      await assert.rejects(middleware.wrapToolCall(request, async () => { throw abort; }),
        error => error === abort);
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(middleware.wrapToolCall({
        ...request, runtime: { signal: controller.signal },
      }, async () => { throw failure; }), error => error === failure);
    } finally {
      if (savedAgent !== undefined) process.env.AGENT365_OBS_AGENT_ID = savedAgent;
    }

    exporter.reset();
    failTool = false;
    const emailTurn = {
      ...turn,
      activity: { ...turn.activity, type: 'event', channelId: 'msteams' },
      sendActivity: async activity => { sent.push(activity); },
    };
    await new A365Agent().handleAgentNotificationActivity(emailTurn, {}, {
      notificationType: 'email',
      emailNotification: { id: 'offline-email', conversationId: 'email-conversation' },
    });
    await provider.forceFlush();
    const emailSpans = exporter.getFinishedSpans();
    assert.equal(emailSpans.filter(span => span.attributes['gen_ai.operation.name'] === 'invoke_agent').length, 1);
    assert.equal(emailSpans.filter(span => span.attributes['gen_ai.operation.name'] === 'execute_tool').length, 2);
    assert.equal(emailSpans.filter(span => span.attributes['gen_ai.operation.name']?.toLowerCase() === 'chat').length, 4);
    assert.ok(!JSON.stringify(emailSpans.map(span => ({ attributes: span.attributes, events: span.events }))).includes(sentinel));
    assert.ok(emailSpans.every(span => span.attributes['microsoft.channel.name'] === 'outlook'),
      'invocation, inference and tool spans all use the email override');

    exporter.reset();
    const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
    const identityKeys = ['AGENT365_OBS_AGENT_ID', 'AGENT365_OBS_TENANT_ID'];
    const savedIdentities = identityKeys.map(key => process.env[key]);
    try {
      for (const key of identityKeys) {
        process.env[key] = example.match(new RegExp(`^${key}=(.*)$`, 'm'))[1].trim();
      }
      await new A365Agent().handleAgentMessageActivity({
        ...turn, activity: { ...turn.activity, recipient: {} },
      }, {});
      await provider.forceFlush();
      assert.equal(exporter.getFinishedSpans().length, 0,
        'Playground turns using example placeholder identities do not open scopes');
    } finally {
      identityKeys.forEach((key, index) => {
        if (savedIdentities[index] === undefined) delete process.env[key];
        else process.env[key] = savedIdentities[index];
      });
    }
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousAzureKey === undefined) delete process.env.AZURE_OPENAI_API_KEY;
    else process.env.AZURE_OPENAI_API_KEY = previousAzureKey;
    await provider.shutdown();
    trace.disable();
    context.disable();
  }
});
