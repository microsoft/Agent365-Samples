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
useMicrosoftOpenTelemetry({
  enableConsoleExporters: false,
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
