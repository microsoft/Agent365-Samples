// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { InMemorySpanExporter, SimpleSpanProcessor } = require("@opentelemetry/sdk-trace-base");
const { useMicrosoftOpenTelemetry, shutdownMicrosoftOpenTelemetry } = require("@microsoft/opentelemetry");
const { Activity } = require("@microsoft/agents-activity");

Object.assign(process.env, {
  ENABLE_A365_OBSERVABILITY_EXPORTER: "false",
  PERPLEXITY_API_KEY: "test-only",
  agentic_type: "agentic",
  agentic_scopes: "https://graph.microsoft.com/.default",
  agentic_connectionName: "serviceConnection",
  agentic_altBlueprintConnectionName: "serviceConnection",
  connections__serviceConnection__settings__clientId: "33333333-3333-4333-8333-333333333333",
  connections__serviceConnection__settings__tenantId: "22222222-2222-4222-8222-222222222222",
  connections__serviceConnection__settings__clientSecret: "test-only",
});
const exporter = new InMemorySpanExporter();
useMicrosoftOpenTelemetry({
  enableConsoleExporters: false,
  tracesPerSecond: 0,
  samplingRatio: 1,
  spanProcessors: [new SimpleSpanProcessor(exporter)],
  a365: { enabled: true, enableObservabilityExporter: false, useS2SEndpoint: true },
});
const telemetry = require("../dist/observability");
const { handleMessage } = require("../dist/agent");
const { PerplexityClient } = require("../dist/perplexityClient");

function context() {
  const replies = [];
  return {
    replies,
    turnState: new Map(),
    activity: Activity.fromObject({
      type: "message",
      id: "test-turn",
      text: "PR267 offline trace test",
      channelId: "msteams",
      serviceUrl: "https://example.com",
      from: { id: "channel-user", aadObjectId: "44444444-4444-4444-8444-444444444444", name: "Test Caller" },
      recipient: {
        id: "channel-bot",
        name: "Test Agent",
        agenticAppId: "11111111-1111-4111-8111-111111111111",
        agenticAppBlueprintId: "33333333-3333-4333-8333-333333333333",
        aadObjectId: "55555555-5555-4555-8555-555555555555",
      },
      conversation: { id: "test-conversation", tenantId: "22222222-2222-4222-8222-222222222222" },
      channelData: { tenant: { id: "22222222-2222-4222-8222-222222222222" } },
    }),
    async sendActivity(activity) {
      replies.push(activity);
      return { id: "test-response" };
    },
  };
}

test("message handler emits a parented invoke/chat/output trace with real caller attribution", async (t) => {
  t.after(() => shutdownMicrosoftOpenTelemetry());
  t.mock.method(telemetry, "isTracingEnabled", () => true);
  t.mock.method(PerplexityClient.prototype, "invokeAgent", async () => "Offline model answer");
  const turn = context();
  await handleMessage(turn);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 3);
  const byOperation = new Map(spans.map((span) => [span.attributes["gen_ai.operation.name"], span]));
  assert.deepEqual([...byOperation.keys()].sort(), ["chat", "invoke_agent", "output_messages"]);
  const root = byOperation.get("invoke_agent");
  for (const span of spans) {
    assert.equal(span.spanContext().traceId, root.spanContext().traceId);
    if (span !== root) {
      assert.equal(span.parentSpanContext.spanId, root.spanContext().spanId);
    }
    assert.equal(span.attributes["gen_ai.agent.id"], "11111111-1111-4111-8111-111111111111");
    assert.equal(span.attributes["user.id"], "44444444-4444-4444-8444-444444444444");
    assert.equal(span.attributes["gen_ai.conversation.id"], "test-conversation");
    assert.equal(span.attributes["microsoft.channel.name"], "msteams");
    assert.equal(span.attributes["microsoft.session.id"], "test-conversation");
    assert.match(JSON.stringify(span.attributes["gen_ai.output.messages"]), /Offline model answer/);
  }
  assert.equal(root.attributes["microsoft.a365.agent.blueprint.id"], "33333333-3333-4333-8333-333333333333");
  assert.equal(byOperation.get("chat").attributes["gen_ai.provider.name"], "perplexity");
  assert.equal(turn.replies.at(-1), "Offline model answer");
});

test("message failures log useful error fields without telemetry or payloads", async (t) => {
  t.mock.method(telemetry, "isTracingEnabled", () => false);
  const logged = t.mock.method(console, "error", () => {});
  const turn = context();
  for (const status of [401, 429, 500, undefined]) {
    logged.mock.resetCalls();
    const error = Object.assign(new Error("Synthetic provider failure"), {
      name: "ProviderError",
      ...(status !== undefined ? { status } : {}),
      request: { body: turn.activity.text, apiKey: "test-secret" },
      response: { body: "private response content" },
    });
    const invoke = t.mock.method(PerplexityClient.prototype, "invokeAgent", async () => {
      throw error;
    });
    await handleMessage(turn);
    invoke.mock.restore();
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [[
      "Perplexity message handling failed.",
      {
        name: "ProviderError",
        message: "Synthetic provider failure",
        ...(status !== undefined ? { status } : {}),
      },
    ]]);
    assert.equal(turn.replies.at(-1), "Sorry, something went wrong while processing your request.");
  }
});
