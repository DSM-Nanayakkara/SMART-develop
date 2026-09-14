# API reference

Base URL: `http://<server-ip>:3000`

Every route except `/health` requires a key in the `x-api-key` header. There are two, and they
are not interchangeable:

| Key | Used by | Can |
|---|---|---|
| `DEVICE_API_KEY` — `dev-device-key-8f42c1a9` | ESP32-S3 controller, ESP32-CAM | Report state and events, upload images, read and acknowledge commands |
| `APP_API_KEY` — `dev-mobile-key-3b77e0d5` | Mobile app | Read status, events and images; reset the alert |

Both are defined in [`server/src/config.js`](../server/src/config.js) and can be overridden with
environment variables of the same name. A device key presented to an app route gets a 401, and
vice versa.

Errors are always JSON: `{ "error": "<code>", "message": "<human readable>" }`.

---

## Health

### `GET /health`

No authentication. Use it to check reachability from a phone browser or the serial monitor
before worrying about keys. Deliberately returns nothing sensitive.

```bash
curl http://192.168.1.50:3000/health
```

```json
{
  "ok": true,
  "service": "door-lock-server",
  "uptimeSeconds": 431,
  "controllerLastSeenAt": "2026-09-14T17:20:14.157Z",
  "serverTime": "2026-09-14T17:21:02.884Z"
}
```

---

## Device routes

Prefix `/api/device`. Device key required.

### `POST /api/device/state`

Heartbeat and state report. **The reply is also the command channel** — it carries any pending
reset, so the controller does not need a second request to find out about one.

Send it at least every 60 s or the server marks the controller offline.

```jsonc
// request
{
  "state": "locked",        // locked | unlocked | wrong-attempt | alarm | offline
  "doorClosed": true,       // optional
  "failedAttempts": 0       // optional
}
```

```jsonc
// 200
{
  "ok": true,
  "alertActive": false,
  "resetRequested": false,  // true -> stop alarming, then POST /commands/ack
  "serverTime": "2026-09-14T17:21:02.884Z"
}
```

```bash
curl -X POST http://192.168.1.50:3000/api/device/state \
  -H "x-api-key: dev-device-key-8f42c1a9" \
  -H "content-type: application/json" \
  -d '{"state":"locked","doorClosed":true,"failedAttempts":0}'
```

### `POST /api/device/events`

Report a security event. Raises the alert, sets the lock state (`alarm` for a lockout,
`wrong-attempt` otherwise), and returns the id the camera needs.

```jsonc
// request
{
  "type": "lockout",            // wrong-attempt | lockout | door-forced | test
  "reason": "Wrong PIN x3",     // optional, shown in the app
  "failedAttempts": 3,          // optional
  "expectImage": true,          // optional, default true - marks it awaiting a capture
  "deviceId": "esp32-s3-main"   // optional
}
```

```jsonc
// 201
{
  "ok": true,
  "eventId": "evt_mu1idlql_7ce05474",
  "imageUploadPath": "/api/device/events/evt_mu1idlql_7ce05474/image",
  "serverTime": "2026-09-14T17:20:12.300Z"
}
```

A new event clears any reset that was requested before it — an attempt that happens between the
phone pressing reset and the controller collecting it must not be silently wiped.

### `POST /api/device/events/:id/image`

Upload the capture. The body is the **raw JPEG**, not multipart.

| | |
|---|---|
| Content-Type | `image/jpeg` (or `application/octet-stream`) |
| Max size | 2 MB (`MAX_IMAGE_BYTES`) |
| Validation | Must begin with the JPEG SOI marker `FF D8 FF`, else 415 |

```bash
curl -X POST http://192.168.1.50:3000/api/device/events/evt_mu1idlql_7ce05474/image \
  -H "x-api-key: dev-device-key-8f42c1a9" \
  -H "content-type: image/jpeg" \
  --data-binary @capture.jpg
```

```jsonc
// 200
{ "ok": true, "eventId": "evt_…", "bytes": 61234, "uploadedAt": "2026-09-14T17:20:14.100Z" }
```

Errors: `400` empty body, `404` unknown event id, `413` too large, `415` not a JPEG.

### `GET /api/device/commands`

Standalone command check. The firmware does not use this — it reads `resetRequested` out of the
heartbeat reply instead — but it is handy from `curl` when debugging why a reset is not landing.

```jsonc
{
  "resetRequested": true,
  "resetRequestedAt": "2026-09-14T17:25:00.000Z",
  "alertActive": false,
  "activeEventId": null,
  "lockState": "alarm",
  "serverTime": "2026-09-14T17:25:01.100Z"
}
```

### `POST /api/device/commands/ack`

Confirm the reset has been carried out: buzzer silenced, lockout cleared. Sets the lock back to
`locked` and zeroes `failedAttempts`.

Until this is called, `resetRequested` stays true — which is what makes a reset pressed while the
controller was unplugged still take effect when it boots.

```bash
curl -X POST http://192.168.1.50:3000/api/device/commands/ack \
  -H "x-api-key: dev-device-key-8f42c1a9" -H "content-type: application/json" -d '{}'
```

### `GET /api/device/camera/pending`

The camera's backup path: is any event still waiting for its photo? Returns the newest one only —
an older pending capture is stale, and the person has walked away.

```jsonc
{
  "pending": true,
  "eventId": "evt_mu1idlql_7ce05474",
  "createdAt": "2026-09-14T17:20:12.300Z",
  "imageUploadPath": "/api/device/events/evt_mu1idlql_7ce05474/image"
}
```

---

## App routes

Prefix `/api`. App key required.

### `GET /api/status`

Everything the home screen needs, in one request. This is the 4-second poll.

```jsonc
{
  "lock": {
    "state": "alarm",
    "doorClosed": true,
    "failedAttempts": 3,
    "lastSeenAt": "2026-09-14T17:20:14.157Z",
    "updatedAt": "2026-09-14T17:20:14.157Z",
    "online": true                     // derived: heartbeat within 60 s
  },
  "security": {
    "alertActive": true,
    "activeEventId": "evt_…",
    "resetRequested": false,
    "resetRequestedAt": null,
    "lastResetAt": "2026-09-14T16:58:45.090Z"
  },
  "latestEvent": { /* full event object, or null */ },
  "eventCount": 12,
  "unacknowledgedCount": 3,
  "serverTime": "2026-09-14T17:21:02.884Z"
}
```

### `GET /api/events`

| Query | Default | |
|---|---|---|
| `limit` | 50 | 1–100 |
| `since` | — | ISO timestamp; only events created strictly after it |

```jsonc
{ "events": [ /* newest first */ ], "serverTime": "…" }
```

### `GET /api/events/:id`

```jsonc
{ "event": { /* … */ } }
```

### `GET /api/events/:id/image`

Returns `image/jpeg`.

This is the one route that also accepts the key as `?key=…`, because not every image loader lets
you attach headers to a URL. The app uses the header; the query form is there as a fallback and
for pasting into a browser. A query string ends up in access logs and browser history, which is
why no other route allows it.

```bash
curl -o capture.jpg "http://192.168.1.50:3000/api/events/evt_…/image?key=dev-mobile-key-3b77e0d5"
```

Distinct 404 codes so the app can say something useful:

| `error` | Meaning |
|---|---|
| `not_found` | No such event |
| `image_pending` | The camera has not uploaded yet — retry shortly |
| `image_missing` | No image was captured, or the file is gone |

### `POST /api/events/:id/acknowledge`

Marks an event as seen. Does **not** touch the alarm. The app calls this when the detail screen
opens.

### `POST /api/security/reset`

Clears the alert and queues the reset for the controller.

```jsonc
// 200
{
  "ok": true,
  "resetRequestedAt": "2026-09-14T17:25:00.000Z",
  "pendingControllerAck": true      // app shows "waiting for the door unit to confirm"
}
```

It also marks every event acknowledged and resolved. It does **not** silence the buzzer by
itself — the controller does that when it collects the flag, within about 2 s while alarming.

```bash
curl -X POST http://192.168.1.50:3000/api/security/reset \
  -H "x-api-key: dev-mobile-key-3b77e0d5"
```

---

## Status codes

| Code | When |
|---|---|
| 200 | Fine |
| 201 | Event created |
| 400 | Malformed body, or schema validation failed (the response names the offending field) |
| 401 | Missing or wrong key, or the right key for the wrong role |
| 404 | Unknown event, or no image |
| 413 | Image over `MAX_IMAGE_BYTES` |
| 415 | Upload body is not a JPEG |
| 500 | Unexpected — check the server log |

## Testing the whole thing

```bash
cd server
npm run smoke          # 30 assertions, every route, both keys, the full reset cycle
npm run simulate       # act as the hardware, interactively
```
