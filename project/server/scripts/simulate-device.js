/*
 * Pretend to be the door hardware.
 *
 * Lets you build and test the mobile app before the boards are wired up: it
 * heartbeats like the controller, fires a failed-attempt event with a photo
 * when you press a key, and acknowledges resets that come from the phone, so
 * the whole alert -> notification -> photo -> reset loop works end to end.
 *
 *   node scripts/simulate-device.js                  interactive
 *   node scripts/simulate-device.js --once           fire one event and exit
 *   node scripts/simulate-device.js --image face.jpg use a real photo
 *
 * Point it at another machine with BASE_URL=http://192.168.1.50:3000
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { config } from '../src/config.js';

const BASE = process.env.BASE_URL ?? `http://127.0.0.1:${config.port}`;
const KEY = process.env.DEVICE_API_KEY ?? config.deviceApiKey;

const args = process.argv.slice(2);
const once = args.includes('--once');
const imageArgIndex = args.indexOf('--image');
const imagePath = imageArgIndex >= 0 ? args[imageArgIndex + 1] : null;

// Stand-in for a capture when no real photo is supplied: a valid but tiny
// JPEG, so the app renders a frame rather than a broken image.
const PLACEHOLDER_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAA' +
    'AQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh' +
    'MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpT' +
    'VFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5' +
    'usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iii' +
    'gD//2Q==',
  'base64',
);

const capture = imagePath ? fs.readFileSync(imagePath) : PLACEHOLDER_JPEG;

if (imagePath) {
  console.log(`Using ${imagePath} (${capture.length} bytes) as the capture.`);
} else {
  console.log('Using a 1x1 placeholder image. Pass --image photo.jpg for something recognisable.');
}

async function api(path, { method = 'GET', json, body, contentType } = {}) {
  const headers = { 'x-api-key': KEY };
  if (json !== undefined) headers['content-type'] = 'application/json';
  if (contentType) headers['content-type'] = contentType;

  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : body,
  });

  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

let failedAttempts = 0;
let alarming = false;

async function heartbeat() {
  const { status, payload } = await api('/api/device/state', {
    method: 'POST',
    json: {
      state: alarming ? 'alarm' : 'locked',
      doorClosed: true,
      failedAttempts,
    },
  });

  if (status !== 200) {
    console.error(`  heartbeat failed (${status})`);
    return;
  }

  if (payload.resetRequested) {
    console.log('\n[controller] reset requested by the phone - silencing alarm');
    failedAttempts = 0;
    alarming = false;
    await api('/api/device/commands/ack', { method: 'POST', json: {} });
    console.log('[controller] reset acknowledged, back to normal\n');
    prompt();
  }
}

async function failedAttempt() {
  failedAttempts += 1;
  const lockout = failedAttempts >= 3;

  console.log(
    `\n[controller] failed attempt ${failedAttempts}/3${lockout ? ' - LOCKOUT' : ''}`,
  );

  const { status, payload } = await api('/api/device/events', {
    method: 'POST',
    json: {
      type: lockout ? 'lockout' : 'wrong-attempt',
      reason: failedAttempts % 2 === 0 ? 'Invalid RFID' : 'Wrong PIN',
      failedAttempts,
      expectImage: true,
      deviceId: 'esp32-s3-sim',
    },
  });

  if (status !== 201) {
    console.error(`  event report failed (${status})`, payload);
    return;
  }

  console.log(`[controller] event ${payload.eventId} recorded, triggering camera`);

  // The real camera takes a moment to wake, capture and upload; the app is
  // written to cope with that gap, so reproduce it here.
  setTimeout(async () => {
    const upload = await api(`/api/device/events/${payload.eventId}/image`, {
      method: 'POST',
      body: capture,
      contentType: 'image/jpeg',
    });

    console.log(
      upload.status === 200
        ? `[camera] uploaded ${capture.length} bytes for ${payload.eventId}`
        : `[camera] upload failed (${upload.status})`,
    );
    if (!once) prompt();
  }, 1800);

  if (lockout) {
    alarming = true;
    console.log('[controller] ALARM sounding - waiting for a reset from the phone');
  }
}

function prompt() {
  if (once) return;
  process.stdout.write('\nPress ENTER to simulate a failed attempt, or Ctrl+C to quit > ');
}

//--- run ---------------------------------------------------------------------

const health = await fetch(`${BASE}/health`).catch(() => null);
if (!health || !health.ok) {
  console.error(`Cannot reach the server at ${BASE}. Start it with: npm start`);
  process.exit(1);
}

console.log(`Simulating the door controller against ${BASE}`);

await heartbeat();

if (once) {
  await failedAttempt();
  // Let the delayed upload finish before exiting.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  process.exit(0);
}

setInterval(heartbeat, 10_000);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
rl.on('line', () => failedAttempt());

prompt();
