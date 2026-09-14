# Next steps

What to build next, in order. Each phase is useful on its own and makes the next one easier.

Sizes are rough: **S** = an evening, **M** = a weekend, **L** = a week or more.

---

## Phase 0 — done

- [x] Fastify server with a JSON store and image uploads
- [x] Two-role API key authentication
- [x] Controller firmware: heartbeat, event reporting, camera trigger, resettable alarm
- [x] Camera firmware: HTTP trigger + polling backup, direct upload to the server
- [x] Expo app: status, history, local notifications, photo viewer, alert reset
- [x] 30-assertion smoke test and a hardware simulator for testing without boards

---

## Phase 1 — make it trustworthy

Nothing here adds a feature. All of it is the difference between a demonstration and something
that can guard a door.

### 1.1 TLS end to end — **M**

The single highest-value change: while traffic is cleartext, every other security measure is
decoration. Caddy or nginx in front of the server, the CA certificate pinned in both sketches with
`WiFiClientSecure`, and the cleartext exemptions dropped from `app.json`. Details and code in
[SECURITY.md](SECURITY.md#layer-1--tls-everywhere-do-this-first).

### 1.2 SQLite instead of the JSON file — **S**

`node:sqlite` is built into Node 22+, so this adds no dependency. Gives real queries, indexes,
concurrent readers, and a backup story that is not "copy the file and hope".

The whole database layer is one file, [`server/src/lib/db.js`](../server/src/lib/db.js), behind
`read()` / `update()` / `saveImage()`. Nothing else has to change.

### 1.3 Push notifications — **M**

Turns the app from a monitor into an alerting system: notifications that arrive when the app is
closed. Step-by-step in [MOBILE-APP.md](MOBILE-APP.md#making-it-real-push-notifications).

### 1.4 Heartbeat watchdog — **S**

The server already records `lastSeenAt` and does nothing with it. A timer that notices no
heartbeat for two minutes and notifies the phone catches a door unit that has been unplugged,
jammed, or has crashed — currently the most effective way to defeat the whole system.

### 1.5 Rate limiting — **S**

`@fastify/rate-limit`, per key and per IP. Stops an attacker with the device key flooding the
event log to push real events past the 200-event cap.

### 1.6 Per-device secrets and request signing — **L**

Per-board secrets in NVS, HMAC-signed requests with a timestamp and nonce, then flash encryption
and secure boot on the ESP32-S3. Kills replay attacks and makes a single board revocable. Full
scheme, both sides, in [SECURITY.md](SECURITY.md#layer-2--per-device-identity-with-signed-requests).

### 1.7 User accounts — **L**

Real logins, short-lived JWTs, refresh tokens in `expo-secure-store`, biometrics on the reset
action, and an audit log that records *who*. See
[SECURITY.md](SECURITY.md#layer-3--real-user-accounts-for-the-app).

---

## Phase 2 — make it a system

### 2.1 Manage PINs and cards from the app — **M**

Today the PIN and the authorised UID are literals in the sketch, so changing either means a USB
cable. Move them to the server, have the controller fetch them at boot and on a change, and cache
them in NVS so the door still works offline.

This is where hashing the PIN belongs (store PBKDF2, compare hashes) and where per-user PINs stop
being a rewrite — once each PIN maps to a person, the event log can say *which* person failed.

Enrolling a card becomes: put the app in enrolment mode, tap the card, the controller posts the
UID, the app names it.

### 2.2 Fix the RFID — **M**

UID comparison is not authentication; a UID is copied in seconds with a £3 card. Move to MIFARE
DESFire EV2/EV3 or NTAG 424 DNA with challenge–response. Background in
[SECURITY.md](SECURITY.md#the-rfid-is-cloneable-and-the-pin-is-short).

### 2.3 Remote unlock — **S** once 1.7 exists

The command channel already exists (`resetRequested` is one), so adding `unlockRequested` is
small. It should require biometric confirmation, expire after 30 seconds, and be audited — which
is why it waits for user accounts.

### 2.4 MQTT — **M**

Replaces three polling loops with a broker. No device needs another device's address, latency
drops to ~100 ms, and a second door becomes a subscription rather than a firmware change.
Trade-offs in [CAMERA-INTEGRATION.md](CAMERA-INTEGRATION.md#option-e--mqtt-broker).

### 2.5 OTA firmware updates — **M**

Every fix currently needs a screwdriver. `ArduinoOTA` for the bench; signed images through
ESP-IDF's OTA for anything real — unsigned OTA is a remote code execution feature, not a
convenience.

### 2.6 Retention policy — **S**

Images of people should not be kept forever. Time-based deletion (30 days) rather than the current
count-based cap, plus encryption at rest. Legal context in
[SECURITY.md](SECURITY.md#privacy-and-the-photographs).

---

## Phase 3 — if it keeps growing

| | | |
|---|---|---|
| **Multiple doors** | One server, several controllers, `deviceId` already threaded through every event | M |
| **A short clip instead of a still** | 3 seconds of MJPEG tells you far more than one frame; needs chunked upload and more storage | M |
| **Live view** | The ESP32-CAM can stream MJPEG; the app embeds it. Only on demand — streaming continuously cooks the board | M |
| **Motion pre-capture** | Photograph on approach rather than on failure, so you see them arrive | M |
| **Face recognition** | Server-side, never on the ESP32. Read the privacy section first — this makes the data biometric, with a much higher legal bar | L |
| **Battery backup** | An 18650 and a TP4056 buys an hour. Cutting power currently defeats the lock, the alarm and the reporting at once | S |
| **Tamper switch** | A microswitch in the enclosure, reported as a `door-forced` style event | S |
| **Cloud deployment** | Real domain, real certificate, the phone works away from home. Step-by-step in [DEPLOYMENT.md](DEPLOYMENT.md). Do not do this before Phase 1 — it puts the API on the public internet | M |
| **Web dashboard** | The API is already there; a small React page gives history on a big screen | S |

---

## Deliberate non-goals

- **A local keypad override for the alarm.** Clearing a lockout from the keypad would mean a code
  that an attacker can use, standing right there, having just failed three times.
- **Storing the unlock decision on the server.** The door must work with the network down. The
  server observes and alerts; it never decides.
- **Putting the door logic on the ESP32-CAM.** Not enough free GPIO, and a camera crash would
  take the lock with it.
