// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Microsoft OpenTelemetry bootstrap. Import this before any SDK, HTTP or OpenAI
// module so the distro can instrument them.

import { configDotenv } from 'dotenv';
import { useMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
    createAppTokenResolver,
    isObservabilityExportEnabled,
    type ConnectionProvider,
} from './observability-token-service';

let connection: ConnectionProvider | undefined;

/** Called once the CloudAdapter exists; the token resolver only runs at export time. */
export function setObservabilityConnection(provider: ConnectionProvider): void {
    connection = provider;
}

configDotenv();
// This standalone process exports only to Agent 365, never to inherited collector endpoints.
// The distro also starts an independent SDKStats pipeline unless explicitly disabled.
for (const key of [
    'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
]) delete process.env[key];
process.env.MICROSOFT_OTEL_SDKSTATS_DISABLED = 'true';

useMicrosoftOpenTelemetry({
    azureMonitor: { enabled: false },
    resource: resourceFromAttributes({
        'service.name': 'Scrum Master Sample Agent',
        'service.version': '1.0.0',
    }),
    a365: {
        enabled: true,
        useS2SEndpoint: true,
        enableObservabilityExporter: isObservabilityExportEnabled(),
        durableDelivery: { enabled: false },
        // A standup or Q&A turn emits well over 10 spans once tool calls are traced.
        maxQueueSize: 512,
        tokenResolver: createAppTokenResolver(() => {
            if (!connection) throw new Error('Observability hosting connection is not initialized.');
            return connection();
        }),
    },
    instrumentationOptions: { openaiAgents: { enabled: true } },
});
