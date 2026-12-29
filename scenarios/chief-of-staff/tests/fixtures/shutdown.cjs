// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
const { Server } = require('node:http');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { PersistentMap } = require('../../dist/state/persistentMap');
const signal = process.argv[2];
const state = new PersistentMap({ file: `${signal}.json` });

// Keep the real tracing provider's signal handlers, without external exporters.
const { getGlobalTraceProvider, setTraceProcessors } = require('@openai/agents');
getGlobalTraceProvider();
setTraceProcessors([]);

function stub(id, exports) {
  const filename = require.resolve(id);
  require.cache[filename] = { filename, id: filename, loaded: true, exports };
}
stub('../../dist/agent', { agentApplication: { adapter: {} } });
stub('../../dist/otel', { setObservabilityConnection() {} });
stub('../../dist/util/httpLogger', { installHttpLogging() {} });
stub('../../dist/startup-check', { printStartupBanner() {} });
stub('@microsoft/agents-hosting', { loadAuthConfigFromEnv: () => ({}), authorizeJWT: () => (_req, _res, next) => next() });
let closed = false;
let closes = 0;
stub('@microsoft/opentelemetry', {
  configureA365Hosting() {},
  async shutdownMicrosoftOpenTelemetry() {
    if (!closed) throw new Error('Telemetry shutdown preceded HTTP close');
    process.emit(signal === 'SIGTERM' ? 'SIGINT' : 'SIGTERM');
    await nextTurn();
    state.set('phase', 'drained');
    state.set('closes', closes);
  },
});

const listen = Server.prototype.listen;
Server.prototype.listen = function () {
  const close = this.close.bind(this);
  this.close = (...args) => { closes++; return close(...args); };
  this.once('close', () => { closed = true; });
  return listen.call(this, 0, '127.0.0.1', () => {
    state.set('phase', 'running');
    if (process.platform === 'win32') process.emit(signal);
    else process.kill(process.pid, signal);
  });
};
require('../../dist/index');
