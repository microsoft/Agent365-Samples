// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// It is important to load environment variables before importing other modules
import { configDotenv } from 'dotenv';

configDotenv();

// A365 Observability — best-effort instrumentation (verify against official sample)
import { useMicrosoftOpenTelemetry, shutdownMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createAppTokenResolver, ConnectionProvider } from './observability/app-token-resolver';

let getObsConnection: ConnectionProvider | undefined;
useMicrosoftOpenTelemetry({
  enableConsoleExporters: false,
  resource: resourceFromAttributes({ 'service.name': 'Copilot Studio Sample Agent' }),
  a365: {
    enabled: true,
    enableObservabilityExporter: process.env.ENABLE_A365_OBSERVABILITY_EXPORTER === 'true',
    useS2SEndpoint: true,
    durableDelivery: { enabled: false },
    tokenResolver: createAppTokenResolver(() => {
      if (!getObsConnection) throw new Error('Hosting connection is not initialized.');
      return getObsConnection();
    }),
  },
});

import { AuthConfiguration, authorizeJWT, CloudAdapter, loadAuthConfigFromEnv, Request } from '@microsoft/agents-hosting';
import express, { Response, Express } from 'express'
import { agentApplication } from './agent';

const adapter = agentApplication.adapter as CloudAdapter;
getObsConnection = () => adapter.connectionManager.getDefaultConnection();

// Use request validation middleware only if hosting publicly
const isProduction = Boolean(process.env.WEBSITE_SITE_NAME) || process.env.NODE_ENV === 'production';
const authConfig: AuthConfiguration = isProduction ? loadAuthConfigFromEnv() : {};

const server: Express = express()
server.use(express.json())

// Health endpoint - before auth middleware so it's always accessible
server.get('/api/health', (_req, res: Response) => {
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

server.use(authorizeJWT(authConfig))

server.post('/api/messages', (req: Request, res: Response) => {
  adapter.process(req, res, async (context) => {
    await agentApplication.run(context)
  })
})

const port = process.env.PORT ? parseInt(process.env.PORT) : 3978;
const host = isProduction ? '0.0.0.0' : '127.0.0.1';
server.listen(port, host, async () => {
  console.log(`\nCopilot Studio Agent listening on http://${host}:${port}`);
  console.log(`Debug: ${process.env.DEBUG || 'disabled'}`);
}).on('error', async (err: unknown) => {
  console.error('Server error:', err);
  process.exit(1);
}).on('close', async () => {
  console.log('Server closed');
  process.exit(0);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdownMicrosoftOpenTelemetry().then(
      () => process.exit(0),
      () => { console.error('Telemetry shutdown failed.'); process.exit(1); },
    );
  });
}
