// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { setObservabilityConnection } from './otel'; // Configure the distro before loading HTTP or OpenAI modules.

// Install global axios HTTP tracing (only active when LOG_HTTP=true).
// Must run before any module that imports axios makes a request.
import { installHttpLogging } from './util/httpLogger';
installHttpLogging();

// Print a boot-time config summary BEFORE any other imports run so misconfig
// shows up before Foundry/A365 clients start swallowing/complaining.
import { printStartupBanner } from './startup-check';
printStartupBanner();

import {
  AuthConfiguration,
  authorizeJWT,
  CloudAdapter,
  loadAuthConfigFromEnv,
  Request,
} from '@microsoft/agents-hosting';
import { configureA365Hosting, shutdownMicrosoftOpenTelemetry, type HostingAdapterLike } from '@microsoft/opentelemetry';
import express, { Response } from 'express';

import { agentApplication } from './agent';

// Always load auth config from env — Teams sends real JWTs regardless of
// NODE_ENV. `isDevelopment` only controls things like the default bind host.
const isDevelopment = process.env.NODE_ENV === 'development';
const authConfig: AuthConfiguration = loadAuthConfigFromEnv();

console.log(
  `[server] NODE_ENV=${process.env.NODE_ENV}, isDevelopment=${isDevelopment}`
);

// Install hosting-layer observability middleware on the shared adapter so every
// turn gets baggage (caller/tenant/agent id) + outbound-span logging.
const sharedAdapter = (agentApplication as unknown as { adapter: CloudAdapter }).adapter;
setObservabilityConnection(() => sharedAdapter.connectionManager.getDefaultConnection());
// Hosting allows a missing activity tenant ID; the distro middleware handles this at runtime.
configureA365Hosting(sharedAdapter as HostingAdapterLike, {
  enableBaggage: true,
  enableOutputLogging: true,
});

// Last-resort safety net. Without these, an unhandled rejection from the
// connector (e.g. a 502 Bad Gateway trying to send an outbound Activity, or
// the default onTurnError itself throwing) tears the whole Node process
// down — which also kills the scheduler / capture poller. Log and keep the
// server (and the cron/poll loops) alive.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[process] unhandledRejection — keeping process alive.', {
    reason: (reason as Error)?.message ?? reason,
    stack: (reason as Error)?.stack,
    promise: String(promise),
  });
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException — keeping process alive.', {
    message: err?.message,
    stack: err?.stack,
  });
});

const server = express();
server.use(express.json());

// Health probe — placed BEFORE auth middleware so it doesn't require auth.
server.get('/api/health', (_req, res: Response) => {
  res
    .status(200)
    .json({ status: 'healthy', service: 'cos-agent', timestamp: new Date().toISOString() });
});

server.use(authorizeJWT(authConfig));

// Bot Framework / Agent 365 Activity Bus endpoint.
server.post('/api/messages', (req: Request, res: Response) => {
  sharedAdapter.process(req, res, async (context) => {
    await agentApplication.run(context);
  });
});

const port = Number(process.env.PORT) || 3978;
const host = process.env.HOST ?? (isDevelopment ? 'localhost' : '0.0.0.0');

const listener = server
  .listen(port, host, () => {
    console.log(`[server] listening on ${host}:${port}`);
  })
  .on('error', (err: unknown) => {
    console.error('[server] failed to start:', err);
    process.exit(1);
  })
  .on('close', async () => {
    console.log('[server] closed');
    try {
      await shutdownMicrosoftOpenTelemetry();
      process.exit(0);
    } catch (error) {
      console.error('Telemetry shutdown failed:', error);
      process.exit(1);
    }
  });

let shuttingDown = false;
function closeServer(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  listener.close();
}

// OpenAI tracing defers process exit only while another signal handler is registered.
process.on('SIGINT', closeServer);
process.on('SIGTERM', closeServer);
