import crypto from 'node:crypto';
import { config } from '../config.js';

/*
 * Shared-secret authentication.
 *
 * Callers send `x-api-key: <key>`. There are two keys, not one: the firmware
 * key can only report events, and the mobile key can only read them and reset
 * the alert. That split costs nothing here and means a key pulled off a device
 * (firmware is trivially dumpable over UART) cannot silently clear its own
 * alarm.
 *
 * Limits worth being explicit about, all addressed in ../../../docs/SECURITY.md:
 *   - the key is a bearer token: anyone who reads it can replay it,
 *   - there is no per-device identity, so one compromised key means all devices,
 *   - over plain HTTP the key crosses the LAN in cleartext.
 */

const ROLE_KEYS = {
  device: () => config.deviceApiKey,
  app: () => config.appApiKey,
};

function matches(candidate, expected) {
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(String(expected));
  // timingSafeEqual throws on a length mismatch, so compare lengths first and
  // still run the constant-time compare on equal-length input.
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** True when `candidate` is the key configured for `role`. */
export function isValidKey(role, candidate) {
  const expected = ROLE_KEYS[role];
  if (!expected) throw new Error(`unknown auth role: ${role}`);
  if (!candidate) return false;
  return matches(candidate, expected());
}

/** Fastify preHandler that rejects anything without the given role's key. */
export function requireKey(role) {
  const expected = ROLE_KEYS[role];
  if (!expected) throw new Error(`unknown auth role: ${role}`);

  return async function authenticate(request, reply) {
    const provided = request.headers['x-api-key'];

    if (!provided || !matches(provided, expected())) {
      request.log.warn(
        { role, ip: request.ip, url: request.url },
        'rejected request with missing or invalid api key',
      );
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'A valid x-api-key header is required.',
      });
    }
  };
}
