import { API_BASE_URL, API_KEY, REQUEST_TIMEOUT_MS } from '../config';

/*
 * Thin wrapper over fetch. Every call carries the shared API key, times out
 * rather than hanging forever on a phone that has wandered off the WiFi, and
 * turns a failure into an Error with a message worth showing on screen.
 */

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'network_error' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request(path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        'x-api-key': API_KEY,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    // Abort and DNS/connection failures both land here, and they mean very
    // different things to someone standing in front of a door.
    if (err.name === 'AbortError') {
      throw new ApiError('The server did not respond in time.', { code: 'timeout' });
    }
    throw new ApiError(
      `Cannot reach the server at ${API_BASE_URL}. Check that it is running and that this phone is on the same WiFi.`,
      { code: 'unreachable' },
    );
  } finally {
    clearTimeout(timer);
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (response.status === 401) {
      throw new ApiError('The app is using the wrong API key.', {
        status: 401,
        code: 'unauthorized',
      });
    }
    throw new ApiError(payload.message ?? `Request failed (${response.status}).`, {
      status: response.status,
      code: payload.error ?? 'request_failed',
    });
  }

  return payload;
}

/** Lock state, alert state and the newest event, in one call. */
export const fetchStatus = () => request('/api/status');

export const fetchEvents = (limit = 50) => request(`/api/events?limit=${limit}`);

export const fetchEvent = (id) => request(`/api/events/${id}`);

/** Clears the alert here; the controller picks it up on its next poll. */
export const resetSecurityAlert = () =>
  request('/api/security/reset', { method: 'POST' });

export const acknowledgeEvent = (id) =>
  request(`/api/events/${id}/acknowledge`, { method: 'POST' });

/*
 * Source object for <Image>.
 *
 * The key travels in the query string rather than an x-api-key header because
 * React Native silently drops the headers of a plain object source on Android.
 * Image.android.js copies `source.headers` onto the native `headers` prop only
 * when the source is an *array*; for a single object it reads just `uri`,
 * `width` and `height`, and the native side takes headers from that prop and
 * nowhere else. The request therefore arrives unauthenticated, the server
 * answers 401, and the detail screen reports that the photo could not be
 * downloaded.
 *
 * GET /api/events/:id/image is the one route that accepts `?key=`, added for
 * exactly this situation. The cost is that the key shows up in the server's
 * access log, which that route's own comment and docs/SECURITY.md already call
 * out.
 */
export const imageSource = (eventId) => ({
  uri: `${API_BASE_URL}/api/events/${eventId}/image?key=${encodeURIComponent(API_KEY)}`,
  // The capture for a given event never changes once uploaded, so the event id
  // in the URL is cache key enough.
  cache: 'force-cache',
});
