const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const { initDatabase, closeDatabase } = require('./db');
const inventory = require('./inventory');
const { log, withCorrelation } = require('./log');

// The same .proto file the main application uses: it is the contract between the two.
const PROTO_PATH = path.join(__dirname, '..', '..', 'proto', 'inventory.proto');

const definition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true, // keep the field names of the .proto (product_id, not productId)
  defaults: true, // a missing field gets its default value (0, "", [])
});
const { InventoryService } = grpc.loadPackageDefinition(definition).inventory.v1;

/**
 * Turns an async function (request => reply) into a gRPC handler.
 * Errors we threw on purpose keep their status code. Anything else is a bug: it is logged,
 * and the client only gets INTERNAL, without the details (they could reveal internals).
 */
function handle(name, fn) {
  return (call, callback) => {
    // Requirement 6: the API sends the correlation ID as gRPC metadata ("x-correlation-id"). Only an ID-like value
    // is used (letters, digits, - and _), so nobody can break the log lines through it.
    const sent = String(call.metadata.get('x-correlation-id')[0] ?? '');
    const correlationId = /^[A-Za-z0-9_-]{1,64}$/.test(sent) ? sent : undefined;
    const started = process.hrtime.bigint();
    withCorrelation(correlationId, () =>
      fn(call.request)
        .then((reply) => {
          log('info', `${name} done`, { method: name, duration_ms: Number(process.hrtime.bigint() - started) / 1e6 });
          callback(null, reply);
        })
        .catch((err) => {
          if (err instanceof inventory.RpcError) {
            log('warn', `${name} refused: ${err.message}`, { method: name, grpc_code: err.code });
            return callback(err);
          }
          log('error', `${name} failed`, { method: name, error: String(err?.stack ?? err) });
          callback({ code: grpc.status.INTERNAL, message: 'Internal error in the inventory service.' });
        }));
  };
}

async function main() {
  await initDatabase();

  const server = new grpc.Server();
  server.addService(InventoryService.service, {
    GetStock: handle('GetStock', inventory.getStock),
    Reserve: handle('Reserve', inventory.reserve),
    Release: handle('Release', inventory.release),
    SetStock: handle('SetStock', inventory.setStock),
  });

  const address = `0.0.0.0:${process.env.PORT ?? 50051}`;
  // Plain HTTP/2 without TLS: inside Docker only the app container talks to this service.
  server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err) => {
    if (err) {
      log('error', 'Could not listen', { error: String(err) });
      process.exit(1);
    }
    log('info', `Inventory gRPC service listening on ${address}`);
  });

  // "docker compose stop" sends SIGTERM: finish the calls in progress, then exit.
  process.on('SIGTERM', () => {
    log('info', 'Stopping...');
    server.tryShutdown(() => closeDatabase().then(() => process.exit(0)));
  });
}

main().catch((err) => {
  log('error', 'Inventory service could not start', { error: String(err?.stack ?? err) });
  process.exit(1);
});
