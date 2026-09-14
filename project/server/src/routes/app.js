import fs from 'node:fs';
import { read, update, imagePath } from '../lib/db.js';
import { isValidKey } from '../lib/auth.js';

/*
 * Routes used by the mobile client. All of them require the app API key.
 *
 * The phone polls /status on a short interval; anything it has not seen before
 * (a newer event id, or alertActive flipping to true) becomes a local
 * notification. Tapping it opens the event, which is where the capture is
 * fetched from. "Reset security alert" ends up at POST /security/reset.
 */
export default async function appRoutes(fastify) {
  fastify.addHook('preHandler', async (request, reply) => {
    const headerKey = request.headers['x-api-key'];

    /*
     * The image route also accepts ?key=... because not every image loader
     * lets you attach headers to a URL. It is the same secret either way, but
     * a query string ends up in access logs and browser history, so only this
     * one read-only route allows it. See docs/SECURITY.md.
     */
    const allowQueryKey = request.routeOptions?.config?.allowQueryKey === true;
    const queryKey = allowQueryKey ? request.query?.key : undefined;

    if (isValidKey('app', headerKey) || isValidKey('app', queryKey)) return;

    request.log.warn({ ip: request.ip, url: request.url }, 'rejected app request');
    return reply.code(401).send({
      error: 'unauthorized',
      message: 'A valid x-api-key header is required.',
    });
  });

  //--------------------------------------------------------------------------
  // Everything the home screen needs, in one poll
  //--------------------------------------------------------------------------
  fastify.get('/status', async () => {
    const doc = read();
    const latest = doc.events[0] ?? null;

    // The controller heartbeats every few seconds; if we have not heard from
    // it in a minute the phone should say so rather than show a stale "locked".
    const lastSeen = doc.lock.lastSeenAt ? Date.parse(doc.lock.lastSeenAt) : 0;
    const online = lastSeen > 0 && Date.now() - lastSeen < 60_000;

    return {
      lock: { ...doc.lock, online },
      security: doc.security,
      latestEvent: latest,
      eventCount: doc.events.length,
      unacknowledgedCount: doc.events.filter((e) => !e.acknowledgedAt).length,
      serverTime: new Date().toISOString(),
    };
  });

  //--------------------------------------------------------------------------
  // Event history
  //--------------------------------------------------------------------------
  fastify.get('/events', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          since: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { limit, since } = request.query;
    let events = read().events;

    if (since) {
      const cutoff = Date.parse(since);
      if (!Number.isNaN(cutoff)) {
        events = events.filter((e) => Date.parse(e.createdAt) > cutoff);
      }
    }

    return { events: events.slice(0, limit), serverTime: new Date().toISOString() };
  });

  fastify.get('/events/:id', async (request, reply) => {
    const event = read().events.find((e) => e.id === request.params.id);
    if (!event) {
      return reply.code(404).send({ error: 'not_found', message: 'Unknown event id.' });
    }
    return { event };
  });

  //--------------------------------------------------------------------------
  // The captured image
  //--------------------------------------------------------------------------
  fastify.get('/events/:id/image', {
    config: { allowQueryKey: true },
  }, async (request, reply) => {
    const event = read().events.find((e) => e.id === request.params.id);

    if (!event) {
      return reply.code(404).send({ error: 'not_found', message: 'Unknown event id.' });
    }

    if (!event.imageFile) {
      // 404 with a distinct code so the app can show "camera did not upload"
      // instead of a generic error.
      return reply.code(404).send({
        error: event.imagePending ? 'image_pending' : 'image_missing',
        message: event.imagePending
          ? 'The camera has not uploaded this capture yet.'
          : 'No image was captured for this event.',
      });
    }

    const file = imagePath(event.imageFile);
    if (!fs.existsSync(file)) {
      return reply.code(404).send({ error: 'image_missing', message: 'Image file is gone.' });
    }

    return reply
      .header('Content-Type', 'image/jpeg')
      .header('Cache-Control', 'private, max-age=86400')
      .send(fs.createReadStream(file));
  });

  //--------------------------------------------------------------------------
  // Mark an event as seen (does not touch the alarm)
  //--------------------------------------------------------------------------
  fastify.post('/events/:id/acknowledge', async (request, reply) => {
    const { id } = request.params;
    const now = new Date().toISOString();

    const found = await update(async (doc) => {
      const event = doc.events.find((e) => e.id === id);
      if (!event) return false;
      event.acknowledgedAt ??= now;
      return true;
    });

    if (!found) {
      return reply.code(404).send({ error: 'not_found', message: 'Unknown event id.' });
    }
    return { ok: true, acknowledgedAt: now };
  });

  //--------------------------------------------------------------------------
  // Clear the security alert
  //--------------------------------------------------------------------------
  /*
   * This does not reach the controller directly. It lowers the alert here and
   * raises resetRequested, which the controller picks up on its next poll and
   * confirms with POST /api/device/commands/ack. Pull rather than push because
   * the controller sits on a DHCP address behind the same NAT as everything
   * else, and nothing outside the LAN can open a connection to it.
   */
  fastify.post('/security/reset', async (request) => {
    const now = new Date().toISOString();

    return update(async (doc) => {
      doc.security.alertActive = false;
      doc.security.activeEventId = null;
      doc.security.resetRequested = true;
      doc.security.resetRequestedAt = now;

      for (const event of doc.events) {
        event.acknowledgedAt ??= now;
        event.resolvedAt ??= now;
      }

      request.log.info('security alert reset from mobile client');

      return {
        ok: true,
        resetRequestedAt: now,
        // The phone shows "waiting for the door unit to confirm" until the
        // controller acks, which is visible as resetRequested going false.
        pendingControllerAck: true,
      };
    });
  });
}
