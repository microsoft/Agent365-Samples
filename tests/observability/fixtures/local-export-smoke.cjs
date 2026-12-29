// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../../..');
// All six bootstraps use the same published distro; no scenario deployment is required.
const installed = Module.createRequire(path.join(root, 'nodejs/langchain/sample-agent/package.json'));
const ts = installed('typescript');
function loadSource(filename) {
  const mod = new Module(filename);
  mod.require = name => name.startsWith('./')
    ? loadSource(path.resolve(path.dirname(filename), `${name}.ts`)) : installed(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, filename);
  return mod.exports;
}

async function main() {
  const requests = [];
  const collector = http.createServer((req, res) => {
    requests.push(req.url);
    req.resume();
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await once(collector, 'listening');
  try {
    const endpoint = `http://127.0.0.1:${collector.address().port}`;
    const connection = `InstrumentationKey=00000000-0000-4000-8000-000000000001;IngestionEndpoint=${endpoint}`;
    Object.assign(process.env, {
      ENABLE_A365_OBSERVABILITY_EXPORTER: 'false',
      OTEL_TRACES_SAMPLER: 'always_on',
      OTEL_NODE_RESOURCE_DETECTORS: 'none',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
      APPLICATIONINSIGHTS_CONNECTION_STRING: connection,
      APPLICATIONINSIGHTS_STATS_CONNECTION_STRING: connection,
      MICROSOFT_OTEL_SDKSTATS_DISABLED: 'false',
    });
    delete process.env.APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL;
    loadSource(path.join(root, process.argv[2], 'src/otel.ts'));
    const { trace, metrics } = installed('@opentelemetry/api');
    const { logs } = installed('@opentelemetry/api-logs');
    try {
      const span = trace.getTracer('offline').startSpan('local-only-regression-span');
      assert.ok(span.isRecording());
      span.end();
      metrics.getMeter('offline').createCounter('offline_count').add(1);
      logs.getLogger('offline').emit({ body: 'local-only log' });
      assert.equal(process.env.MICROSOFT_OTEL_SDKSTATS_DISABLED, 'true', 'independent SDKStats is disabled');
    } finally {
      await installed('@microsoft/opentelemetry').shutdownMicrosoftOpenTelemetry();
    }
    assert.deepEqual(requests, [], 'no telemetry may reach an ambient collector, even at shutdown');
  } finally {
    await new Promise(resolve => collector.close(resolve));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
