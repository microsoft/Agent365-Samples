// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { configDotenv } from 'dotenv';
import { useMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createAppTokenResolver, type ConnectionProvider } from './observability-token-service';

let connection: ConnectionProvider | undefined;
export function setObservabilityConnection(provider: ConnectionProvider): void {
  connection = provider;
}

configDotenv({ override: true });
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
    'service.name': 'Chief of Staff Agent',
    'service.version': '0.1.0',
  }),
  a365: {
    enabled: true,
    useS2SEndpoint: true,
    enableObservabilityExporter: ['true', '1', 'yes', 'on'].includes(
      process.env.ENABLE_A365_OBSERVABILITY_EXPORTER?.trim().toLowerCase() ?? '',
    ),
    durableDelivery: { enabled: false },
    maxQueueSize: 512,
    tokenResolver: createAppTokenResolver(() => {
      if (!connection) throw new Error('Observability hosting connection is not initialized.');
      return connection();
    }),
  },
  instrumentationOptions: { openaiAgents: { enabled: true } },
});
