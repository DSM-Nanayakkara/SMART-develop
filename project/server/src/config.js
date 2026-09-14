import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..');

/*
 * PROTOTYPE CREDENTIALS.
 *
 * These keys are hardcoded on purpose for this stage of the project: the same
 * literals appear in the ESP32 firmware and in the mobile client so the three
 * parts can talk to each other without any enrolment flow.
 *
 * This is NOT how the final system should authenticate. See
 * ../../docs/SECURITY.md for the threat model and the migration plan
 * (per-device keys, HMAC-signed requests, TLS, user accounts).
 *
 * Every value can still be overridden with an environment variable, so nothing
 * here has to be edited when the system moves off the bench.
 */
export const config = {
  host: process.env.HOST ?? '0.0.0.0',
  port: Number(process.env.PORT ?? 3000),

  // Key used by the ESP32-S3 controller and the ESP32-CAM.
  deviceApiKey: process.env.DEVICE_API_KEY ?? 'dev-device-key-8f42c1a9',

  // Key used by the mobile client.
  appApiKey: process.env.APP_API_KEY ?? 'dev-mobile-key-3b77e0d5',

  // JSON "database" + captured images.
  databaseDir: process.env.DATABASE_DIR ?? path.join(serverRoot, 'database'),

  // Largest JPEG the ESP32-CAM is allowed to upload (SVGA @ quality 10 is
  // typically 40-90 KB, so 2 MB is a generous ceiling).
  maxImageBytes: Number(process.env.MAX_IMAGE_BYTES ?? 2 * 1024 * 1024),

  // Events kept in the JSON file. Oldest are pruned past this, together with
  // their image files, so a bench prototype cannot fill the disk.
  maxEvents: Number(process.env.MAX_EVENTS ?? 200),

  // How long the controller should treat a security alert as active if it
  // cannot reach the server (documented for the firmware, not enforced here).
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

export const LOCK_STATES = Object.freeze([
  'locked',
  'unlocked',
  'wrong-attempt',
  'alarm',
  'offline',
]);

export const EVENT_TYPES = Object.freeze([
  'wrong-attempt',
  'lockout',
  'door-forced',
  'test',
]);
