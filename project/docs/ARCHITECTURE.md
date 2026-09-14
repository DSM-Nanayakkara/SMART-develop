# Architecture

How the four moving parts fit together, what state lives where, and why each decision went the
way it did.

---

## 1. Components

| Component | Runs on | Job |
|---|---|---|
| **Door controller** | ESP32-S3 UNO | All access-control logic. Keypad, RC522 RFID reader, ultrasonic presence sensor, reed switch, buzzer, LCD, lock actuator. Reports to the server; triggers the camera. |
| **Capture module** | ESP32-CAM (RHYX-M21-45 / AI-Thinker) | Takes one photo when told to, uploads it to the server. Knows nothing about doors. |
| **Server** | Node 20+ / Fastify | Single source of truth. Stores events and images, holds the alert state, relays the phone's reset request to the controller. |
| **Mobile client** | Expo / React Native | Shows lock state and history, raises notifications, displays captures, clears the alert. |

The controller and the camera are separate boards on purpose. The ESP32-CAM has almost no free
GPIO once the camera bus and the SD lines are accounted for — there is nowhere to hang a 4×4
keypad, an SPI RFID reader, an I²C LCD and a servo. Splitting the roles also means a camera
crash cannot take the lock down with it.

---

## 2. The failed-attempt flow

This is the path that matters; everything else is bookkeeping.

```
Person          Controller              Server                Camera            Phone
  │                  │                     │                     │                 │
  │ wrong PIN        │                     │                     │                 │
  ├─────────────────▶│                     │                     │                 │
  │                  │ failedAttempts++    │                     │                 │
  │                  │                     │                     │                 │
  │                  │ POST /device/events │                     │                 │
  │                  ├────────────────────▶│                     │                 │
  │                  │                     │ store event         │                 │
  │                  │                     │ alertActive = true  │                 │
  │                  │                     │ imagePending = true │                 │
  │                  │◀────────────────────┤                     │                 │
  │                  │   201 { eventId }   │                     │                 │
  │                  │                     │                     │                 │
  │                  │ GET /capture?eventId=…&key=…              │                 │
  │                  ├──────────────────────────────────────────▶│                 │
  │                  │◀──────── 202 queued ──────────────────────┤                 │
  │                  │                     │                     │ capture          │
  │  buzzer, LCD     │                     │                     │ (warm-up frames) │
  │◀─────────────────┤                     │                     │                 │
  │                  │                     │ POST …/image (JPEG) │                 │
  │                  │                     │◀────────────────────┤                 │
  │                  │                     │ imagePending = false│                 │
  │                  │                     │                     │                 │
  │                  │                     │◀──── GET /api/status (every 4 s) ──────┤
  │                  │                     ├──── alertActive, latestEvent ─────────▶│
  │                  │                     │                     │   notification   │
  │                  │                     │                     │                 │
  │                  │                     │◀──── POST /api/security/reset ─────────┤
  │                  │                     │ alertActive = false │                 │
  │                  │                     │ resetRequested=true │                 │
  │                  │ POST /device/state  │                     │                 │
  │                  ├────────────────────▶│                     │                 │
  │                  │◀─ resetRequested ───┤                     │                 │
  │  buzzer off      │                     │                     │                 │
  │◀─────────────────┤ POST /commands/ack  │                     │                 │
  │                  ├────────────────────▶│ state = locked      │                 │
```

Two details worth pulling out:

**The event is reported before the alarm starts.** The controller posts the event, gets the id,
triggers the camera, and only then begins sounding. If it alarmed first the phone would get the
notification after the buzzer had been going for however long the HTTP round trip took.

**The photo arrives after the notification.** The event exists the moment the PIN is rejected;
the capture takes another one to two seconds (WiFi wake, sensor warm-up frames, upload). The app
is written around this: an event carries `imagePending: true` until the upload lands, the detail
screen shows a spinner and re-fetches every 2.5 s, and it gives up after 30 s and says so.

---

## 3. State model

### Lock state (server's view)

```
          ┌────────────┐  correct PIN + card   ┌──────────────┐
          │   locked   │──────────────────────▶│   unlocked   │
          └────────────┘                       └──────────────┘
             ▲      │                                 │
             │      │ wrong PIN / wrong card          │ door closes
             │      ▼                                 │
             │  ┌────────────────┐                    │
             └──│ wrong-attempt  │◀───────────────────┘
       reset    └────────────────┘
       acked          │ 3rd failure
             ┌────────▼────────┐
             │      alarm      │  buzzer sounds until the phone clears it
             └─────────────────┘
```

`offline` is a fifth state, set by the server when the controller has not been heard from — see
below.

### Who owns what

| State | Owned by | Notes |
|---|---|---|
| `failedAttempts` | Controller | Mirrored to the server for display. The controller's copy is the one that triggers the lockout. |
| `lock.state` | Controller | The server records what it was last told. |
| `lock.online` | Server | Derived, never stored: true if the last heartbeat was under 60 s ago. |
| `security.alertActive` | Server | Raised by an event, lowered by the phone. |
| `security.resetRequested` | Server | Raised by the phone, lowered when the controller acks. |
| Events and images | Server | Append-only, oldest pruned past 200. |

The two security flags are deliberately separate. `alertActive` is what the phone displays;
`resetRequested` is an instruction that has not yet been delivered. Collapsing them into one
would mean the app could not distinguish "cleared and confirmed" from "cleared, but the door unit
is offline and is still making a noise in the hallway".

---

## 4. Why the controller pulls instead of being pushed to

The phone cannot talk to the door unit. The controller has a DHCP address behind a home router,
no port forwarding, and no public name. Even on the same LAN, its address moves when the lease
expires and plenty of home APs have client isolation switched on.

So the reset is left on the server as a flag, and the controller collects it:

- **idle** — on the heartbeat, every 15 s
- **alarming** — every 2 s, because that is when someone is standing in front of a buzzer

The reply to `POST /api/device/state` carries `resetRequested`, so the alarm loop's poll is both
the heartbeat and the command check in one request. This matters more than it looks: without the
heartbeat during the alarm, the server would mark the controller offline after a minute and the
app would show "door unit offline" next to a live, sounding alarm.

The flag survives the controller being unplugged. Reset pressed while it is off is still waiting
when it boots, and `setup()` clears the lockout before the first person walks up.

---

## 5. Why polling, three times over

Polling appears in three places, and each time it beat the alternative for a different reason.

**Controller → server (15 s / 2 s).** The alternative is a persistent connection — MQTT or a
websocket. Both mean reconnection logic on a device whose main loop is a blocking state machine
full of `delay()` calls. A poll that fails is simply retried at the next interval with no state
to get wrong. MQTT becomes worth it when there is more than one door: see
[CAMERA-INTEGRATION.md](CAMERA-INTEGRATION.md#option-e--mqtt-broker).

**Camera → server (3 s, backup only).** The fast path is the controller pushing the trigger
straight to the camera, which takes about 200 ms. The poll exists so a camera the controller
cannot reach — moved DHCP lease, AP isolation, camera rebooted — still does its job, a few
seconds later. Both paths de-duplicate on event id.

**Phone → server (4 s).** A websocket would save battery and shave a couple of seconds. It would
also need reconnection handling across backgrounding, network changes and doze, to deliver a
notification that — being a local notification — only fires in the foreground anyway. When this
moves to real push notifications the polling loop stops being the delivery mechanism and becomes
just the screen refresh. See [MOBILE-APP.md](MOBILE-APP.md).

---

## 6. Data

`server/database/db.json`, rewritten after every mutation:

```jsonc
{
  "version": 1,
  "lock": {
    "state": "alarm",              // locked | unlocked | wrong-attempt | alarm | offline
    "doorClosed": true,
    "failedAttempts": 3,
    "lastSeenAt": "2026-09-14T17:20:14.157Z",
    "updatedAt":  "2026-09-14T17:20:14.157Z"
  },
  "security": {
    "alertActive": true,
    "activeEventId": "evt_mu1idlql_7ce05474",
    "resetRequested": false,
    "resetRequestedAt": null,
    "lastResetAt": "2026-09-14T16:58:45.090Z"
  },
  "events": [                      // newest first, capped at 200
    {
      "id": "evt_mu1idlql_7ce05474",
      "type": "wrong-attempt",     // wrong-attempt | lockout | door-forced | test
      "reason": "Wrong PIN",
      "failedAttempts": 1,
      "deviceId": "esp32-s3-main",
      "createdAt": "2026-09-14T17:20:12.300Z",
      "imagePending": false,
      "imageFile": "evt_mu1idlql_7ce05474.jpg",
      "imageUploadedAt": "2026-09-14T17:20:14.100Z",
      "acknowledgedAt": null,      // set when the phone opens it
      "resolvedAt": null           // set when the alert is reset
    }
  ]
}
```

Images live beside it in `server/database/images/<eventId>.jpg`. Pruning an event deletes its
image, so the directory cannot grow without bound.

**Concurrency.** Every mutation goes through one promise chain, so a heartbeat and an image
upload arriving together cannot interleave a read-modify-write. The flush is write-to-temp then
rename, so a crash mid-write cannot truncate the file, and a corrupt file on startup is moved
aside rather than silently overwritten.

**A Windows-specific wrinkle.** The rename intermittently fails with `EPERM` when OneDrive,
Defender or the search indexer has the file open for a moment. It is transient, so the flush
retries with a short backoff and falls back to an in-place write. This repository lives in a
OneDrive folder, so it is not a theoretical concern — it showed up on the first test run.

---

## 7. Design decisions

| Decision | Why | What it costs |
|---|---|---|
| **JSON file, not SQLite** | The brief called for it, and no dependency means no build step on the ESP32-adjacent tooling. | Rewrites the whole file per mutation; no queries; wrong past a few hundred events. First thing to replace — see [NEXT-STEPS.md](NEXT-STEPS.md). |
| **Raw JPEG body, not multipart** | Building a multipart envelope on an ESP32 means holding the frame plus the envelope in RAM. The camera has no reason to send anything but the one image. | Non-standard for a web API. Costs one custom content-type parser on the server. |
| **Two API keys, not one** | The firmware key cannot clear an alarm and the app key cannot forge events. Firmware is dumpable over USB in seconds. | Two constants to keep in sync instead of one. |
| **Event id created server-side** | The id is what ties the photo to the attempt. A server-generated id cannot collide across reboots the way a device counter can. | The camera cannot act before the controller has reported, which is the correct ordering anyway. |
| **Expo, not bare React Native** | Runs on a physical phone through Expo Go with no Android Studio or Xcode, which is what makes this testable at all. `expo-notifications` handles the channel and permission plumbing. | Expo Go cannot do remote push (needs a development build), and native modules need a rebuild. |
| **No navigation library** | Two screens. A modal is enough. | Would need revisiting at four or five screens. |
| **Controller reports before alarming** | The notification should land as the buzzer starts, not after. | One HTTP round trip (~100 ms on a LAN) before the buzzer. |
| **Camera never handles door logic** | A camera crash must not take the lock down. | A second board and a second WiFi client. |
