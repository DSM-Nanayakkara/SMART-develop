import os from 'node:os';
import Fastify from 'fastify';
import { config } from './config.js';
import { initDatabase, read } from './lib/db.js';
import deviceRoutes from './routes/device.js';
import appRoutes from './routes/app.js';

const fastify = Fastify({
  logger: { level: config.logLevel },
  // Hardware clients are not browsers: without this a malformed request from
  // a half-written firmware would show up as a silent hang instead of a 400.
  disableRequestLogging: false,
  bodyLimit: config.maxImageBytes,
});

/*
 * The ESP32-CAM posts the JPEG as the raw request body. Fastify only knows how
 * to parse JSON out of the box, so teach it to hand image bodies straight
 * through as a Buffer.
 */
for (const mime of ['image/jpeg', 'application/octet-stream']) {
  fastify.addContentTypeParser(mime, { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
}

// Unauthenticated: used to check the server is reachable from the phone or the
// serial monitor before any keys are involved. Deliberately leaks nothing.
fastify.get('/health', async () => {
  const { lock } = read();
  return {
    ok: true,
    service: 'door-lock-server',
    uptimeSeconds: Math.round(process.uptime()),
    controllerLastSeenAt: lock.lastSeenAt,
    serverTime: new Date().toISOString(),
  };
});

await initDatabase(fastify.log);

await fastify.register(deviceRoutes, { prefix: '/api/device' });
await fastify.register(appRoutes, { prefix: '/api' });

fastify.setNotFoundHandler(async (request, reply) => {
  return reply.code(404).send({
    error: 'not_found',
    message: `No route for ${request.method} ${request.url}`,
  });
});

fastify.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, 'request failed');

  if (error.statusCode === 413) {
    return reply.code(413).send({
      error: 'payload_too_large',
      message: `Image exceeds the ${config.maxImageBytes} byte limit.`,
    });
  }

  // Schema validation failures are the firmware's most likely mistake, so say
  // exactly what was wrong rather than returning a bare 400.
  if (error.validation) {
    return reply.code(400).send({
      error: 'bad_request',
      message: error.message,
      details: error.validation,
    });
  }

  return reply.code(error.statusCode ?? 500).send({
    error: 'internal_error',
    message: error.statusCode ? error.message : 'Unexpected server error.',
  });
});

function localAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

try {
  await fastify.listen({ host: config.host, port: config.port });

  const addresses = localAddresses();
  fastify.log.info(
    { addresses },
    'put one of these addresses in the firmware and the mobile client',
  );
  for (const address of addresses) {
    fastify.log.info(`  http://${address}:${config.port}`);
  }
} catch (err) {
  fastify.log.error({ err }, 'failed to start');
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    fastify.log.info(`${signal} received, shutting down`);
    await fastify.close();
    process.exit(0);
  });
}
