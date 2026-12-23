// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');

test('patched Jaeger propagator ignores malformed headers and retains valid trace context', () => {
    const { context, trace, defaultTextMapGetter } = require('@opentelemetry/api');
    const { JaegerPropagator } = require('@opentelemetry/propagator-jaeger');
    const propagator = new JaegerPropagator();
    const base = context.active();
    for (const headers of [{ 'uber-trace-id': '%' }, { 'uberctx-user': '%' }]) {
        assert.doesNotThrow(() => propagator.extract(base, headers, defaultTextMapGetter));
    }
    const valid = propagator.extract(base, {
        'uber-trace-id': '11111111111111111111111111111111:2222222222222222:0:1',
    }, defaultTextMapGetter);
    assert.equal(trace.getSpanContext(valid).traceId, '11111111111111111111111111111111');
});

test('Microsoft OpenTelemetry bootstrap emits A365 scopes locally and ignores ambient collectors', async () => {
    const http = require('node:http');
    const { once } = require('node:events');
    const { createRequire } = require('node:module');
    const requests = [];
    const collector = http.createServer((req, res) => { requests.push(req.url); req.resume(); res.end('{}'); })
        .listen(0, '127.0.0.1');
    await once(collector, 'listening');
    const endpoint = `http://127.0.0.1:${collector.address().port}`;
    const keys = ['ENABLE_A365_OBSERVABILITY_EXPORTER', 'OTEL_NODE_RESOURCE_DETECTORS', 'OTEL_EXPORTER_OTLP_ENDPOINT',
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'MICROSOFT_OTEL_SDKSTATS_DISABLED', 'OTEL_TRACES_SAMPLER'];
    const previous = keys.map(key => process.env[key]);
    Object.assign(process.env, {
        ENABLE_A365_OBSERVABILITY_EXPORTER: 'false',
        OTEL_NODE_RESOURCE_DETECTORS: 'none',
        // The distro's default rate-limited sampler drops spans until it accrues credit.
        OTEL_TRACES_SAMPLER: 'always_on',
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
        MICROSOFT_OTEL_SDKSTATS_DISABLED: 'false',
    });
    // Capture the distro's local console exporter, which is used while A365 export is off.
    const distroRequire = createRequire(require.resolve('@microsoft/opentelemetry'));
    const { ConsoleSpanExporter } = distroRequire('@opentelemetry/sdk-trace-base');
    const captured = [];
    const exporter = mock.method(ConsoleSpanExporter.prototype, 'export', (spans, callback) => {
        captured.push(...spans);
        callback({ code: 0 });
    });
    const context = {
        activity: {
            channelId: 'msteams', conversation: { id: 'offline-sdk-validation' },
            recipient: {
                agenticAppId: '22222222-2222-4222-8222-222222222222',
                tenantId: '11111111-1111-4111-8111-111111111111',
            },
            from: { aadObjectId: '55555555-5555-4555-8555-555555555555' },
        },
    };
    const { shutdownMicrosoftOpenTelemetry } = require('@microsoft/opentelemetry');
    try {
        require('../src/otel.ts');
        assert.equal(process.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined, 'inherited collector endpoints are cleared');
        assert.equal(process.env.MICROSOFT_OTEL_SDKSTATS_DISABLED, 'true');
        const obs = require('../src/observability.ts');
        await obs.runWithTurnBaggage(context, () => obs.withInvokeAgentScope(context, 'offline input', () =>
            obs.withExecuteToolScope('offline_tool', { value: 1 }, async () => 'offline output')));
        await shutdownMicrosoftOpenTelemetry();
        const semantic = captured.filter(span => span.attributes['gen_ai.operation.name']);
        assert.deepEqual(semantic.map(span => span.attributes['gen_ai.operation.name']).sort(), ['execute_tool', 'invoke_agent']);
        assert.ok(semantic.every(span => span.attributes['gen_ai.agent.id'] === context.activity.recipient.agenticAppId));
        assert.deepEqual(requests, [], 'no telemetry may reach an ambient collector, even at shutdown');
    } finally {
        exporter.mock.restore();
        await new Promise(resolve => collector.close(resolve));
        keys.forEach((key, index) => {
            if (previous[index] === undefined) delete process.env[key];
            else process.env[key] = previous[index];
        });
    }
});
