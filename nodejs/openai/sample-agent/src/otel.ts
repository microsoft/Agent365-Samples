// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { configDotenv } from 'dotenv';
import { useMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createObservabilityTokenResolver, isObservabilityExportEnabled } from './observability-token-service';

configDotenv();
// This standalone process exports only to Agent 365, never to inherited collector endpoints.
// The distro also starts an independent SDKStats pipeline unless explicitly disabled.
for (const key of [
  'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
]) delete process.env[key];
process.env['MICROSOFT_OTEL_SDKSTATS_DISABLED'] = 'true';

useMicrosoftOpenTelemetry({
  azureMonitor: { enabled: false },
  resource: resourceFromAttributes({
    'service.name': 'OpenAI Sample Agent',
    'service.version': '1.0.0',
  }),
  a365: {
    enabled: true,
    useS2SEndpoint: true,
    enableObservabilityExporter: isObservabilityExportEnabled(),
    durableDelivery: { enabled: false },
    maxQueueSize: 10,
    maxExportBatchSize: 10,
    tokenResolver: createObservabilityTokenResolver(),
  },
  instrumentationOptions: { openaiAgents: { enabled: true } },
});
