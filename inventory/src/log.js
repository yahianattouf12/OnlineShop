// Requirement 6: the inventory service writes one JSON object per log line, like the API and the worker, with the
// correlation ID of the request it is serving. No library: JSON.stringify is enough.
const os = require('node:os');
const { AsyncLocalStorage } = require('node:async_hooks');

// AsyncLocalStorage keeps a value for "this call" across every await inside it (like AsyncLocal in .NET):
// two gRPC calls at the same time each see their own correlation ID.
const context = new AsyncLocalStorage();

/** Runs fn with this correlation ID as "the current one" for every log line written inside it. */
function withCorrelation(correlationId, fn) {
  return context.run({ correlationId }, fn);
}

/** log('info', 'Reserve done', { order_id: '...' }) -> {"time":...,"level":"info","service":"inventory",...} */
function log(level, message, fields = {}) {
  const line = {
    time: new Date().toISOString(),
    level,
    service: 'inventory',
    instance: os.hostname(),
    message,
  };
  const correlationId = context.getStore()?.correlationId;
  if (correlationId) line.correlation_id = correlationId;
  Object.assign(line, fields);
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

module.exports = { log, withCorrelation };