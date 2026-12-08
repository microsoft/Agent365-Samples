// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// It is important to load environment variables before importing other modules
import { configDotenv } from 'dotenv';

configDotenv();

// Initialize Microsoft OpenTelemetry distro for observability.
// Must be called before importing other modules so instrumentations can patch libraries.
// See: https://github.com/microsoft/opentelemetry-distro-javascript
import { useMicrosoftOpenTelemetry, shutdownMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import { createObservabilityTokenResolver, isObservabilityExportEnabled } from './observability-token-service';

// Console exporters are useful for local development but noisy and potentially
// sensitive (gen-ai content) in production. Enable only outside production.
const enableConsoleExporters = process.env.NODE_ENV !== 'production' && !process.env.WEBSITE_SITE_NAME;

useMicrosoftOpenTelemetry({
  enableConsoleExporters,
  a365: {
    enabled: true,
    useS2SEndpoint: true,
    enableObservabilityExporter: isObservabilityExportEnabled(),
    durableDelivery: { enabled: false },
    tokenResolver: createObservabilityTokenResolver(),
  },
  instrumentationOptions: {
    // Explicit invoke/chat/tool scopes avoid duplicate LangGraph invoke_agent spans.
    langchain: { enabled: false },
  },
});

import { AuthConfiguration, authorizeJWT, CloudAdapter, loadAuthConfigFromEnv, Request } from '@microsoft/agents-hosting';
import express, { Response, Express } from 'express'
import { agentApplication } from './agent';

// Use request validation middleware only if hosting publicly
const isProduction = Boolean(process.env.WEBSITE_SITE_NAME) || process.env.NODE_ENV === 'production';
const authConfig: AuthConfiguration = isProduction ? loadAuthConfigFromEnv() : {};

const server: Express = express()
server.use(express.json())

// Health endpoint - placed BEFORE auth middleware so it doesn't require authentication
server.get('/api/health', (req, res: Response) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString()
  });
});

server.use(authorizeJWT(authConfig))

server.post('/api/messages', (req: Request, res: Response) => {
  const adapter = agentApplication.adapter as CloudAdapter;
  adapter.process(req, res, async (context) => {
    await agentApplication.run(context)
  })
})

const port = Number(process.env.PORT) || 3978
const host = isProduction ? '0.0.0.0' : '127.0.0.1';
const listener = server.listen(port, host, async () => {
  console.log(`\nServer listening on http://${host}:${port} for appId ${authConfig.clientId} debug ${process.env.DEBUG}`)
}).on('error', async (err: unknown) => {
  console.error(err);
  process.exit(1);
}).on('close', async () => {
  console.log('Server closed');
  try {
    await shutdownMicrosoftOpenTelemetry();
    process.exit(0);
  } catch (error) {
    console.error('Telemetry shutdown failed:', error);
    process.exit(1);
  }
});

process.once('SIGINT', () => listener.close());
process.once('SIGTERM', () => listener.close());
