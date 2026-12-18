// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Configure the Microsoft OpenTelemetry distro (and load .env) before any SDK,
// HTTP or OpenAI module is imported so they can be instrumented.
import { setObservabilityConnection } from './otel';

import { installConsoleLogging } from './util/logger';
installConsoleLogging();

// Install global axios HTTP tracing (only active when LOG_HTTP=true). MUST run
// before any module that imports axios makes a request, otherwise we miss the
// early Jira / Graph calls.
import { installHttpLogging } from './util/httpLogger';
installHttpLogging();

// Print boot-time config summary so misconfig shows up before Jira/SharePoint
// clients initialize. Invalid runtime settings are fatal, including in development.
import { printStartupBanner, validateStartupConfiguration } from './startup-check';
printStartupBanner();
try {
  validateStartupConfiguration();
} catch (e) {
  console.error('[startup] Invalid configuration:', (e as Error).message);
  process.exit(1);
}

// Last-resort safety nets. Without these, an unhandled rejection from the
// connector (e.g. a 502 trying to send an outbound Activity, or an axios error
// bubbling up from a scheduler tick) tears the whole Node process down —
// which also kills the local-cron loops. Log and keep the server alive.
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

import { AuthConfiguration, authorizeJWT, CloudAdapter, loadAuthConfigFromEnv, Request } from '@microsoft/agents-hosting';
import { configureA365Hosting, shutdownMicrosoftOpenTelemetry, type HostingAdapterLike } from '@microsoft/opentelemetry';
import express, { Response } from 'express'

// Only explicit local development permits anonymous hosting.
const isDevelopment = process.env.NODE_ENV === 'development';
const authConfig: AuthConfiguration = isDevelopment ? {} : loadAuthConfigFromEnv();
if (!isDevelopment && !authConfig.clientId?.trim()) {
  console.error('[startup] Hosting clientId is required outside NODE_ENV=development. Configure connections__service_connection__settings__clientId.');
  process.exit(1);
}

import { agentApplication } from './agent';

// Hosting-layer observability middleware applies caller/tenant/agent baggage to
// every inbound turn; the export token resolver uses the adapter's connection.
const sharedAdapter = agentApplication.adapter as CloudAdapter;
setObservabilityConnection(() => sharedAdapter.connectionManager.getDefaultConnection());
// Hosting allows a missing activity tenant ID; the distro middleware handles this at runtime.
configureA365Hosting(sharedAdapter as unknown as HostingAdapterLike, {
  enableBaggage: true,
  enableOutputLogging: true,
});

// SMA extensions
import { triggerStandup } from './handlers/standup';
import { runWarnCheck } from './handlers/warn';
import { runSprintCloseReport } from './handlers/report';
import { runSprintSummary } from './handlers/sprint-summary';
import { startLocalScheduler } from './cron/local-scheduler';
import { getInternalTriggerToken } from './config';

console.log(`Environment: NODE_ENV=${process.env.NODE_ENV}, isDevelopment=${isDevelopment}`);

const server = express()
server.use(express.json())

// Lightweight request logger: prints every incoming HTTP request so we can see
// whether Teams / A365 platform is actually reaching us via the dev tunnel.
server.use((req, _res, next) => {
  console.log(`[HTTP] ${new Date().toISOString()} ${req.method} ${req.originalUrl}`);
  next();
});

// Health endpoint - placed BEFORE auth middleware so it doesn't require authentication
server.get('/api/health', (req, res: Response) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString()
  });
});

// SMA: internal trigger endpoints for Azure Function timers. Guarded by a shared
// secret (`INTERNAL_TRIGGER_TOKEN`) sent in the `x-internal-token` header. Placed
// BEFORE the JWT middleware because Functions call this over plain HTTP.
const internalToken = getInternalTriggerToken();
if (!internalToken) {
  if (!isDevelopment) {
    console.error(
      '[security] FATAL: INTERNAL_TRIGGER_TOKEN is required outside NODE_ENV=development. ' +
      'Refusing to start with unauthenticated /api/internal/* endpoints.',
    );
    process.exit(1);
  }
  console.warn(
    '[security] INTERNAL_TRIGGER_TOKEN is empty — /api/internal/* is UNAUTHENTICATED. ' +
    'Set INTERNAL_TRIGGER_TOKEN in .env before deploying anywhere non-local.',
  );
}
function requireInternalToken(req: express.Request, res: Response): boolean {
  const provided = req.get('x-internal-token') ?? '';
  if (!internalToken) {
    // Convention: empty token in .env => endpoint is open (dev-only). The one-shot
    // warning above logs this condition; each request stays quiet.
    if (isDevelopment) return true;
    res.status(503).json({ error: 'internal trigger token is not configured' });
    return false;
  }
  if (provided !== internalToken) {
    res.status(401).json({ error: 'invalid internal token' });
    return false;
  }
  return true;
}

function readSprintId(req: express.Request, res: Response): number | undefined | null {
  const value = req.query.sprintId;
  if (value === undefined) return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const sprintId = Number(value);
    if (Number.isSafeInteger(sprintId) && sprintId > 0) return sprintId;
  }
  console.warn('[internal] Rejected invalid sprintId query parameter.');
  res.status(400).json({ error: 'sprintId must be a single positive safe integer containing digits only.' });
  return null;
}

server.post('/api/internal/standup-trigger', async (req, res: Response) => {
  if (!requireInternalToken(req, res)) return;
  try {
    const result = await triggerStandup({ source: 'http' });
    res.status(200).json(result);
  } catch (e) {
    console.error('[internal] standup-trigger failed:', (e as Error).message);
    res.status(500).json({ error: (e as Error).message });
  }
});

server.post('/api/internal/nightly-check', async (req, res: Response) => {
  if (!requireInternalToken(req, res)) return;
  const sprintId = readSprintId(req, res);
  if (sprintId === null) return;
  const force = String(req.query.force ?? '').toLowerCase();
  // `?forceAlert=true` makes the Warn check DM the SM regardless of whether the
  // thresholds actually tripped. Handy for a demo when the sprint hasn't run
  // long enough to trip organically.
  const forceAlert = String(req.query.forceAlert ?? '').toLowerCase() === 'true';

  const result: Record<string, unknown> = { ok: true };

  // ?force=warn — run only Warn. ?force=report — run only Report.
  // The default also runs the date-gated T-2 RAG summary.
  try {
    if (force !== 'report') {
      result.warn = await runWarnCheck({ forceAlert });
    }
  } catch (e) {
    result.warnError = (e as Error).message;
    console.error('[internal] warn failed:', (e as Error).message);
  }
  try {
    if (force !== 'warn') {
      const isForce = force === 'report' || force === 'both' || force === 'all';
      const report = await runSprintCloseReport({ force: isForce, sprintId });
      result.report = report;
      if (report.error) {
        result.reportError = report.error;
        console.error('[internal] report delivery failed:', report.error);
      }
    }
  } catch (e) {
    result.reportError = (e as Error).message;
    console.error('[internal] report failed:', (e as Error).message);
  }

  if (force !== 'warn' && force !== 'report') {
    try {
      const summary = await runSprintSummary({ sprintId });
      result.summary = summary;
      if (summary.error) {
        result.summaryError = summary.error;
        console.error('[internal] sprint-summary delivery failed:', summary.error);
      }
    } catch (e) {
      result.summaryError = (e as Error).message;
      console.error('[internal] sprint-summary failed:', (e as Error).message);
    }
  }
  result.ok = !Object.keys(result).some(key => key.endsWith('Error'));
  res.status(result.ok ? 200 : 500).json(result);
});

server.post('/api/internal/sprint-summary', async (req, res: Response) => {
  if (!requireInternalToken(req, res)) return;
  const sprintId = readSprintId(req, res);
  if (sprintId === null) return;
  const force = String(req.query.force ?? '').toLowerCase() === 'true';
  try {
    const result = await runSprintSummary({ force, sprintId });
    res.status(result.error ? 500 : 200).json(result);
  } catch (e) {
    console.error('[internal] sprint-summary failed:', (e as Error).message);
    res.status(500).json({ error: (e as Error).message });
  }
});

server.use(authorizeJWT(authConfig))

server.post('/api/messages', (req: Request, res: Response) => {
  const adapter = agentApplication.adapter as CloudAdapter;
  return adapter.process(req, res, async (context) => {
    await agentApplication.run(context)
  })
})

const port = Number(process.env.PORT) || 3978
// Host is configurable; default to localhost for development, 0.0.0.0 for everything else
const host = process.env.HOST ?? (isDevelopment ? 'localhost' : '0.0.0.0');

// Finish startup before exposing health or accepting requests. The global
// exception handlers deliberately keep runtime failures alive, so exit explicitly.
try {
  startLocalScheduler();
} catch (e) {
  console.error('[startup] Failed to start local scheduler:', (e as Error).message);
  process.exit(1);
}

const listener = server.listen(port, host, () => {
  console.log(`\nServer listening on ${host}:${port} for appId ${authConfig.clientId} debug ${process.env.DEBUG}`)
}).on('error', async (err: unknown) => {
  console.error(err);
  process.exit(1);
}).on('close', async () => {
  console.log('Server closed');
  // Drain buffered spans before exiting.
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