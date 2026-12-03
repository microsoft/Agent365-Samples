// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { configDotenv } from 'dotenv';
import { useMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createObservabilityTokenResolver, isObservabilityExportEnabled } from './observability-token-service';

configDotenv();
useMicrosoftOpenTelemetry({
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
