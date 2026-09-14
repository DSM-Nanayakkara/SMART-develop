import { config, LOCK_STATES, EVENT_TYPES } from '../config.js';
import { read, update, newId, saveImage, pruneEvents } from '../lib/db.js';
import { requireKey } from '../lib/auth.js';

/*
 * Routes used by the hardware: the ESP32-S3 controller and the ESP32-CAM.
 * All of them require the device API key.
 *
 * The controller drives the conversation:
 *   1. every few seconds it POSTs /state   (heartbeat + current lock state)
 *   2. on a failed attempt it POSTs /events, which returns an eventId
 *   3. it hands that eventId to the camera, which uploads the JPEG to
 *      /events/:id/image
 *   4. while alarming it polls /commands to find out when the phone has
 *      cleared the alert, then confirms with /commands/ack
 */
export default async function deviceRoutes(fastify) {
  fastify.addHook('preHandler', requireKey('device'));

  //--------------------------------------------------------------------------
  // Heartbeat + state report
  //--------------------------------------------------------------------------
  fastify.post('/state', {
    schema: {
      body: {
        type: 'object',
        required: ['state'],
        properties: {
          state: { type: 'string', enum: [...LOCK_STATES] },
          doorClosed: { type: 'boolean', nullable: true },
          failedAttempts: { type: 'integer', minimum: 0, maximum: 99 },
        },
      },
    },
  }, async (request) => {
    const { state, doorClosed = null, failedAttempts = 0 } = request.body;
    const now = new Date().toISOString();

    return update(async (doc) => {
      doc.lock = {
        state,
        doorClosed,
        failedAttempts,
        lastSeenAt: now,
        updatedAt: now,
      };

      // The reply doubles as the command channel so a controller that only
      // heartbeats still learns about a reset without a second request.
      return {
        ok: true,
        alertActive: doc.security.alertActive,
        resetRequested: doc.security.resetRequested,
        serverTime: now,
      };
    });
  });

  //--------------------------------------------------------------------------
  // Report a security event (wrong PIN / wrong card / 3-strike lockout)
  //--------------------------------------------------------------------------
  fastify.post('/events', {
    schema: {
      body: {
        type: 'object',
        required: ['type'],
        properties: {
          type: { type: 'string', enum: [...EVENT_TYPES] },
          reason: { type: 'string', maxLength: 120 },
          failedAttempts: { type: 'integer', minimum: 0, maximum: 99 },
          expectImage: { type: 'boolean' },
          deviceId: { type: 'string', maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    const {
      type,
      reason = '',
      failedAttempts = 0,
      expectImage = true,
      deviceId = 'esp32-s3-main',
    } = request.body;

    const now = new Date().toISOString();
    const eventId = newId();

    const event = {
      id: eventId,
      type,
      reason,
      failedAttempts,
      deviceId,
      createdAt: now,
      imagePending: expectImage,
      imageFile: null,
      imageUploadedAt: null,
      acknowledgedAt: null,
      resolvedAt: null,
    };

    await update(async (doc) => {
      doc.events.unshift(event);
      await pruneEvents(doc);

      // A lockout is the hard state; a single wrong attempt still raises the
      // alert so the phone shows it, but leaves the lock in 'wrong-attempt'.
      doc.lock.state = type === 'lockout' ? 'alarm' : 'wrong-attempt';
      doc.lock.failedAttempts = failedAttempts;
      doc.lock.lastSeenAt = now;
      doc.lock.updatedAt = now;

      doc.security.alertActive = true;
      doc.security.activeEventId = eventId;
      // A fresh event invalidates a reset that was requested before it.
      doc.security.resetRequested = false;
      doc.security.resetRequestedAt = null;
    });

    request.log.info({ eventId, type, reason }, 'security event recorded');

    return reply.code(201).send({
      ok: true,
      eventId,
      // Path the camera should POST the JPEG to.
      imageUploadPath: `/api/device/events/${eventId}/image`,
      serverTime: now,
    });
  });

  //--------------------------------------------------------------------------
  // Image upload (raw JPEG body, sent by the ESP32-CAM)
  //--------------------------------------------------------------------------
  fastify.post('/events/:id/image', {
    // Raw body rather than multipart: building a multipart envelope on an
    // ESP32 means holding the frame plus the envelope in RAM, and the camera
    // has no reason to send anything but the one JPEG.
    bodyLimit: config.maxImageBytes,
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', maxLength: 64 } },
      },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;

    if (!Buffer.isBuffer(body) || body.length === 0) {
      return reply.code(400).send({
        error: 'bad_request',
        message: 'Expected a raw JPEG body with Content-Type: image/jpeg.',
      });
    }

    // Cheap sanity check: every JPEG starts FF D8 FF.
    if (!(body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff)) {
      return reply.code(415).send({
        error: 'unsupported_media_type',
        message: 'Body does not start with a JPEG SOI marker.',
      });
    }

    const snapshot = read();
    if (!snapshot.events.some((e) => e.id === id)) {
      return reply.code(404).send({ error: 'not_found', message: 'Unknown event id.' });
    }

    const fileName = await saveImage(id, body);
    const now = new Date().toISOString();

    await update(async (doc) => {
      const event = doc.events.find((e) => e.id === id);
      if (!event) return;
      event.imageFile = fileName;
      event.imagePending = false;
      event.imageUploadedAt = now;
    });

    request.log.info({ eventId: id, bytes: body.length }, 'capture uploaded');

    return { ok: true, eventId: id, bytes: body.length, uploadedAt: now };
  });

  //--------------------------------------------------------------------------
  // Command channel: has the phone cleared the alert?
  //--------------------------------------------------------------------------
  fastify.get('/commands', async () => {
    const { security, lock } = read();
    return {
      resetRequested: security.resetRequested,
      resetRequestedAt: security.resetRequestedAt,
      alertActive: security.alertActive,
      activeEventId: security.activeEventId,
      lockState: lock.state,
      serverTime: new Date().toISOString(),
    };
  });

  /*
   * The controller calls this once it has actually silenced the buzzer and
   * returned to the idle loop. Until it does, resetRequested stays set, so a
   * reset pressed while the controller was offline is still delivered when it
   * comes back.
   */
  fastify.post('/commands/ack', async (request) => {
    const now = new Date().toISOString();

    return update(async (doc) => {
      doc.security.resetRequested = false;
      doc.security.resetRequestedAt = null;
      doc.security.lastResetAt = now;
      doc.lock.state = 'locked';
      doc.lock.failedAttempts = 0;
      doc.lock.lastSeenAt = now;
      doc.lock.updatedAt = now;

      request.log.info('controller acknowledged security reset');
      return { ok: true, serverTime: now };
    });
  });

  //--------------------------------------------------------------------------
  // Polling fallback for the camera (see docs/CAMERA-INTEGRATION.md, option C)
  //--------------------------------------------------------------------------
  fastify.get('/camera/pending', async () => {
    const { events } = read();
    // Only ever offer the newest pending capture: an older one is stale by the
    // time the camera gets to it, and the person has already walked away.
    const pending = events.find((e) => e.imagePending);

    if (!pending) return { pending: false, eventId: null };

    return {
      pending: true,
      eventId: pending.id,
      createdAt: pending.createdAt,
      imageUploadPath: `/api/device/events/${pending.id}/image`,
    };
  });
}
