/*
 * End-to-end check of the whole API against a running server, in the same
 * order the real hardware walks through it. Run it after changing any route,
 * and again on the deployment machine before wiring the boards up:
 *
 *   npm start                 # in one terminal
 *   npm run smoke             # in another
 *
 * Point it somewhere else with BASE_URL=http://192.168.1.50:3000 npm run smoke
 */
import { config } from '../src/config.js';

const BASE = process.env.BASE_URL ?? `http://127.0.0.1:${config.port}`;
const DEVICE_KEY = process.env.DEVICE_API_KEY ?? config.deviceApiKey;
const APP_KEY = process.env.APP_API_KEY ?? config.appApiKey;

// A real (if tiny) JPEG, so the upload exercises the SOI-marker check and the
// mobile client has something it can actually render.
const ONE_PIXEL_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAA' +
    'AQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh' +
    'MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpT' +
    'VFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5' +
    'usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iii' +
    'gD//2Q==',
  'base64',
);

let failures = 0;
let checks = 0;

function check(label, condition, detail) {
  checks += 1;
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}${detail ? ` -> ${JSON.stringify(detail)}` : ''}`);
  }
}

async function call(path, { method = 'GET', key, json, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (key) init.headers['x-api-key'] = key;
  if (json !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(json);
  }
  if (body !== undefined) init.body = body;

  const response = await fetch(`${BASE}${path}`, init);
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('application/json')
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());

  return { status: response.status, payload, type };
}

console.log(`Testing ${BASE}\n`);

//--- reachability ------------------------------------------------------------
console.log('health + auth');
{
  const health = await call('/health');
  check('GET /health returns 200', health.status === 200, health.payload);

  const noKey = await call('/api/status');
  check('app route without a key is 401', noKey.status === 401, noKey.payload);

  const wrongRole = await call('/api/status', { key: DEVICE_KEY });
  check('device key cannot read app routes', wrongRole.status === 401, wrongRole.payload);

  const wrongRole2 = await call('/api/device/commands', { key: APP_KEY });
  check('app key cannot read device routes', wrongRole2.status === 401, wrongRole2.payload);
}

//--- controller heartbeat ----------------------------------------------------
console.log('\ncontroller heartbeat');
{
  const beat = await call('/api/device/state', {
    method: 'POST',
    key: DEVICE_KEY,
    json: { state: 'locked', doorClosed: true, failedAttempts: 0 },
  });
  check('POST /api/device/state accepted', beat.status === 200, beat.payload);

  const bad = await call('/api/device/state', {
    method: 'POST',
    key: DEVICE_KEY,
    json: { state: 'banana' },
  });
  check('unknown state is rejected', bad.status === 400, bad.payload);
}

//--- failed attempt ----------------------------------------------------------
console.log('\nfailed attempt -> event -> image');
let eventId;
{
  const created = await call('/api/device/events', {
    method: 'POST',
    key: DEVICE_KEY,
    json: {
      type: 'lockout',
      reason: 'Wrong PIN x3',
      failedAttempts: 3,
      expectImage: true,
    },
  });
  check('POST /api/device/events returns 201', created.status === 201, created.payload);
  eventId = created.payload.eventId;
  check('event id returned', typeof eventId === 'string' && eventId.length > 0);

  const pending = await call('/api/device/camera/pending', { key: DEVICE_KEY });
  check(
    'camera sees the pending capture',
    pending.payload.pending === true && pending.payload.eventId === eventId,
    pending.payload,
  );

  const notJpeg = await call(`/api/device/events/${eventId}/image`, {
    method: 'POST',
    key: DEVICE_KEY,
    body: Buffer.from('this is not a jpeg'),
    headers: { 'content-type': 'image/jpeg' },
  });
  check('non-JPEG upload is rejected', notJpeg.status === 415, notJpeg.payload);

  const upload = await call(`/api/device/events/${eventId}/image`, {
    method: 'POST',
    key: DEVICE_KEY,
    body: ONE_PIXEL_JPEG,
    headers: { 'content-type': 'image/jpeg' },
  });
  check('JPEG upload accepted', upload.status === 200, upload.payload);

  const orphan = await call('/api/device/events/evt_does_not_exist/image', {
    method: 'POST',
    key: DEVICE_KEY,
    body: ONE_PIXEL_JPEG,
    headers: { 'content-type': 'image/jpeg' },
  });
  check('upload for an unknown event is 404', orphan.status === 404, orphan.payload);
}

//--- what the phone sees -----------------------------------------------------
console.log('\nmobile client view');
{
  const status = await call('/api/status', { key: APP_KEY });
  check('alert is active', status.payload.security?.alertActive === true, status.payload);
  check('lock state is alarm', status.payload.lock?.state === 'alarm', status.payload.lock);
  check('controller reads as online', status.payload.lock?.online === true, status.payload.lock);
  check(
    'latest event is the one we just made',
    status.payload.latestEvent?.id === eventId,
    status.payload.latestEvent,
  );

  const image = await call(`/api/events/${eventId}/image`, { key: APP_KEY });
  check('image downloads as JPEG', image.status === 200 && image.type.includes('image/jpeg'));
  check(
    'image bytes match what was uploaded',
    Buffer.isBuffer(image.payload) && image.payload.equals(ONE_PIXEL_JPEG),
  );

  const viaQuery = await call(`/api/events/${eventId}/image?key=${APP_KEY}`);
  check('image also loads with ?key=', viaQuery.status === 200);

  const viaQueryWrong = await call(`/api/events/${eventId}/image?key=nope`);
  check('image rejects a wrong ?key=', viaQueryWrong.status === 401);

  const statusQuery = await call(`/api/status?key=${APP_KEY}`);
  check('?key= does not work on other routes', statusQuery.status === 401);

  const events = await call('/api/events?limit=10', { key: APP_KEY });
  check('event list includes it', events.payload.events?.[0]?.id === eventId);
}

//--- reset from the phone ----------------------------------------------------
console.log('\nreset from the phone');
{
  const reset = await call('/api/security/reset', { method: 'POST', key: APP_KEY });
  check('reset accepted', reset.status === 200, reset.payload);

  const status = await call('/api/status', { key: APP_KEY });
  check('alert cleared', status.payload.security?.alertActive === false);
  check('reset is pending for the controller', status.payload.security?.resetRequested === true);

  const commands = await call('/api/device/commands', { key: DEVICE_KEY });
  check('controller is told to reset', commands.payload.resetRequested === true, commands.payload);

  const ack = await call('/api/device/commands/ack', { method: 'POST', key: DEVICE_KEY });
  check('controller ack accepted', ack.status === 200, ack.payload);

  const after = await call('/api/status', { key: APP_KEY });
  check('reset no longer pending', after.payload.security?.resetRequested === false);
  check('lock is back to locked', after.payload.lock?.state === 'locked', after.payload.lock);
  check('failed attempts cleared', after.payload.lock?.failedAttempts === 0);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
