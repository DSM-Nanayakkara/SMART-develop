# Security

What the current system actually protects against, what it does not, how to authenticate
properly, and the concerns that have nothing to do with authentication at all.

The short version: **the prototype's authentication stops a curious stranger on your WiFi and
nothing more.** That is a deliberate, documented trade-off for a bench prototype, not an
oversight — but it must not survive contact with a real door.

---

## Part 1 — What exists today

### The scheme

Three shared secrets, compiled into the source:

| Secret | Held by | Protects |
|---|---|---|
| `DEVICE_API_KEY` | ESP32-S3, ESP32-CAM, server | Reporting events, uploading images, reading commands |
| `APP_API_KEY` | Mobile app, server | Reading events and images, resetting the alert |
| `CAMERA_TRIGGER_KEY` | ESP32-S3, ESP32-CAM | Making the camera take a picture |

Presented as `x-api-key` and compared in constant time (`crypto.timingSafeEqual`), so the
comparison itself does not leak the key a byte at a time.

### What it genuinely does

- Stops an unauthenticated device on the same WiFi from reading your camera captures or clearing
  your alarm by guessing URLs.
- Splits privileges: a device key cannot clear an alarm, an app key cannot forge an event. If the
  firmware key leaks — and firmware keys leak — the attacker cannot silence the alarm they just
  triggered.
- Scopes the query-string key (`?key=`) to the image route alone, so the one place a secret can
  land in a log or browser history is a read-only route.
- Fails closed. No key, wrong key, or right key for the wrong role, all get 401.

### What it does not do

| Weakness | Consequence |
|---|---|
| **Plain HTTP** | Every request crosses the LAN in cleartext. Anyone on the same WiFi can read the key off the wire, then read every capture and clear every alarm. On open or WEP/WPA-shared WiFi, assume they have. |
| **Bearer token, no signature** | A captured request can be replayed verbatim. There is no nonce, no timestamp, no signature. |
| **Key in firmware** | `esptool.py read_flash` dumps an ESP32 over USB in under a minute. Physical access to the door unit yields the device key. |
| **Key in the app bundle** | An APK is a zip. `unzip` plus `grep` gets the app key, and the app key is the one that clears alarms. |
| **One key per role, not per device** | A leak from either board means revoking both, and there is no way to tell which one leaked or to revoke one alone. |
| **No user identity** | The server cannot tell who reset the alarm. "Somebody with the app key" is the whole audit trail. |
| **No rate limiting** | Nothing stops an attacker hammering the API — including brute-forcing a 24-character key, which is impractical, or filling the event log, which is not. |
| **Images unencrypted at rest** | `server/database/images/` is readable by anything running as that user. |
| **PIN in source** | `CORRECT_PIN` is a literal in the sketch. Changing it means reflashing; dumping the flash reveals it. |

### The threat model, honestly

| Attacker | Can they get in? | Can they see the photos? | Can they silence the alarm? |
|---|---|---|---|
| Passer-by with no access | No | No | No |
| Guest on your WiFi | No | **Yes** (sniff the key) | **Yes** |
| Somebody who steals the door unit | Gets the PIN and the device key | **Yes** | No (device key cannot reset) |
| Somebody with the APK | No | **Yes** | **Yes** |
| Attacker with a cloned RFID card | **Yes, if they also have the PIN** | — | — |
| Attacker with a magnet and a screwdriver | See [Part 3](#part-3--concerns-that-are-not-authentication) | — | — |

---

## Part 2 — How to authenticate properly

Four layers. They are listed in the order they should be built, because each is useful on its own
and each makes the next one easier.

### Layer 1 — TLS everywhere *(do this first)*

Everything else is pointless while the key is readable on the wire.

**Server.** Terminate TLS in a reverse proxy rather than in Fastify — Caddy gets a certificate
and renews it with no configuration:

```
door.example.com {
    reverse_proxy localhost:3000
}
```

For a LAN-only deployment with no public name, run an internal CA (`mkcert`, or `step-ca` for
something longer-lived) and install its root on the boards and the phone.

**ESP32.** `WiFiClientSecure` with the CA certificate pinned in the firmware:

```cpp
#include <WiFiClientSecure.h>

static const char ROOT_CA[] PROGMEM = R"(-----BEGIN CERTIFICATE-----
...your CA...
-----END CERTIFICATE-----)";

WiFiClientSecure client;
client.setCACert(ROOT_CA);            // never setInsecure() in production
HTTPClient http;
http.begin(client, "https://door.example.com/api/device/state");
```

Do **not** copy the `client.setInsecure()` from the Telegram example sketch. It disables
certificate validation entirely, which turns TLS into an expensive way to get no security.

Budget for TLS costing an ESP32 roughly 30–50 KB of heap and 200–500 ms on the first handshake.
Use `http.setReuse(true)` and keep the connection alive across the alarm-polling loop.

**Phone.** Once the server is HTTPS, drop `usesCleartextTraffic` from `app.json` and the
`NSAllowsArbitraryLoads` block from the iOS section. Both are only there because the prototype
speaks HTTP.

### Layer 2 — per-device identity with signed requests

Replace the shared bearer key with a per-device secret and an HMAC signature. This kills replay
attacks and makes a single compromised board revocable on its own.

**Provisioning.** Generate a secret per board, store it in NVS (not in the source), and register
it with the server:

```cpp
#include <Preferences.h>
Preferences prefs;
prefs.begin("doorlock", true);
String deviceId     = prefs.getString("device_id");
String deviceSecret = prefs.getString("secret");
```

Write those once with a provisioning sketch, then enable **flash encryption** and **secure boot**
on the ESP32-S3 so a flash dump yields ciphertext. This is the step that makes "somebody steals
the door unit" survivable, and it is a one-way door — you cannot un-burn the eFuses, so practise
on a spare board.

**Signing.** Every request carries the device id, a timestamp, a nonce and an HMAC over the
canonical request:

```
x-device-id:  esp32-s3-main
x-timestamp:  1757869212
x-nonce:      9f2c4e1a7b3d5068
x-signature:  HMAC-SHA256(secret, "POST\n/api/device/events\n1757869212\n9f2c4e1a7b3d5068\n<sha256 of body>")
```

Server side:

```js
import crypto from 'node:crypto';

const MAX_SKEW_SECONDS = 300;
const seenNonces = new Map();          // nonce -> expiry; evict past the skew window

function verify(request, secret) {
  const { 'x-device-id': id, 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sig } = request.headers;

  if (Math.abs(Date.now() / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return false;  // stale
  if (seenNonces.has(nonce)) return false;                                        // replayed

  const bodyHash = crypto.createHash('sha256').update(request.rawBody ?? '').digest('hex');
  const canonical = [request.method, request.routerPath, ts, nonce, bodyHash].join('\n');
  const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;

  seenNonces.set(nonce, Date.now() + MAX_SKEW_SECONDS * 1000);
  return true;
}
```

The ESP32 side is `mbedtls_md_hmac` from the SDK — no extra library. The timestamp needs the
board's clock to be roughly right, so call `configTime()` against an NTP server at boot.

**Even better, if you are already running a CA for Layer 1:** mutual TLS. Give each board a
client certificate (`client.setCertificate()` / `setPrivateKey()`) and let the proxy verify it.
Then identity is the transport's problem and there is no signing code to get wrong. The cost is
certificate lifecycle management on devices that may be offline when one expires.

### Layer 3 — real user accounts for the app

The app key has to go. It is bundled in the APK, it clears alarms, and it identifies nobody.

1. **Accounts on the server.** Email plus password hashed with Argon2id (`argon2` on npm) or
   bcrypt at cost 12+. Or hand it to an identity provider — Auth0, Clerk, Firebase Auth — and skip
   writing password handling yourself, which is usually the right call.
2. **Short-lived access tokens.** A JWT valid for 15 minutes, plus a long-lived refresh token.
   Sign with RS256 so the key can be rotated without redeploying every client.
3. **Store tokens in the secure enclave**, never in `AsyncStorage`:

   ```js
   import * as SecureStore from 'expo-secure-store';
   await SecureStore.setItemAsync('refresh_token', token, {
     keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
   });
   ```
4. **Biometric confirmation for state-changing actions.** Resetting an alarm should need a face
   or a fingerprint (`expo-local-authentication`), because a phone left unlocked on a table
   should not be able to clear a live break-in alert.
5. **Roles.** `owner` can reset alerts, manage PINs and cards, and read history. `guest` gets a
   time-boxed unlock and nothing else. Check on the server, not in the app.
6. **Audit everything.** Every reset, every PIN change, every card enrolment, with the user id and
   the timestamp, in an append-only log. "The alarm was cleared" is much less useful than
   "the alarm was cleared by kavish@… from 192.168.1.9 at 02:14".

### Layer 4 — secrets that are not in the repository

- Move every key to environment variables via a `.env` that is gitignored (the server already
  reads `process.env` for all of them — the literals are only defaults).
- For anything beyond a bench, use a real secret store: Docker secrets, systemd credentials,
  1Password/Vault in CI.
- **Rotate on a schedule and after every person leaves the project.** Rotation only works if
  identity is per-device (Layer 2) — otherwise rotating means reflashing everything at once.
- Add a pre-commit hook (`gitleaks`, `trufflehog`) so the next hardcoded key does not get
  committed by accident.

### What that adds up to

| | Now | After Layer 1 | After Layer 2 | After Layer 3 |
|---|---|---|---|---|
| Sniffing on the LAN | ❌ | ✅ | ✅ | ✅ |
| Replaying a request | ❌ | ❌ | ✅ | ✅ |
| Dumping firmware | ❌ | ❌ | ✅ (+ flash encryption) | ✅ |
| Decompiling the app | ❌ | ❌ | ❌ | ✅ |
| Knowing who did what | ❌ | ❌ | partly | ✅ |
| Revoking one device | ❌ | ❌ | ✅ | ✅ |

---

## Part 3 — Concerns that are not authentication

Authentication is the part that looks like security. These are the parts that actually get doors
opened.

### The RFID is cloneable, and the PIN is short

**The card.** The RC522 reads 13.56 MHz MIFARE Classic, and the firmware compares the **UID**.
A UID is not a secret — it is broadcast to any reader, and a £15 Proxmark or a £3 "magic" card
copies it in seconds. MIFARE Classic's own Crypto1 cipher has been broken since 2008.

*Fix:* move to MIFARE DESFire EV2/EV3 or NTAG 424 DNA and use challenge–response against a key
stored in the card's secure element, so the reader verifies the card can *compute* something
rather than that it can *say* something. If the hardware is fixed, at least authenticate a sector
with a non-default key instead of trusting the UID.

**The PIN.** Four digits is 10,000 combinations, and the three-strike lockout is what saves it —
but the lockout is cleared by a phone, so somebody who can clear it can also keep guessing. Six
digits, per-user PINs, and exponential backoff (1 s, 2 s, 4 s, 8 s…) alongside the lockout.

*Also:* store a hash, not the PIN. Right now `CORRECT_PIN` is a plaintext literal in the sketch.
Store PBKDF2 or bcrypt of the PIN and compare hashes, so a flash dump does not hand over the code.

**Keypad wear** gives away which four digits are in use, cutting 10,000 to 24. Wipe the keypad,
or use a capacitive one.

### Physical attacks

| Attack | Why it works now | Fix |
|---|---|---|
| **Magnet on the reed switch** | The system believes the door is closed whenever it sees a magnet. A magnet held against the frame defeats the "door open" detection entirely. | Use a *balanced* magnetic contact (a biased reed that trips on both too little and too much field), or cross-check with the ultrasonic reading. |
| **Cutting power** | A servo has no holding force unpowered; a solenoid's fail-safe/fail-secure behaviour depends on which you bought. Cutting power also silences the alarm and stops the reporting. | Fail-secure lock, a battery backup (an 18650 plus a TP4056 gets an hour), and a server-side alert when the heartbeat stops — the server already has `lastSeenAt`, nothing raises an alarm from it yet. |
| **Jamming the WiFi** | Deauth floods are trivial on 2.4 GHz, and they stop the notification and the photo. | The heartbeat gap is the signal: no report for 2 minutes should notify the phone. Consider a GSM module for out-of-band alerting. |
| **Attacking the wiring** | The servo/relay control line is low voltage and accessible if the unit is on the outside of the door. | All electronics inside; only the keypad, reader and camera outside. Tamper switch on the enclosure. |
| **Screwdriver on the door frame** | No amount of firmware helps. | This is a lock, not a door. Physical fitting is the other half. |

### Privacy and the photographs

This system photographs people — including, in the ordinary course of things, people who simply
mistyped their own PIN, and anyone who happens to be standing in frame.

- **Have a retention policy.** The server caps at 200 events and deletes older images with them.
  Time-based deletion (30 days) is a better rule for images of people.
- **Encrypt them at rest** if the server is not in your physical control.
- **In the UK/EU this is personal data under UK GDPR**, and a doorbell camera that captures
  anything beyond your own property boundary has already been ruled to engage it
  (*Fairhurst v Woodard*, 2021). A domestic system needs to minimise what is captured beyond the
  doorway; a system covering shared or public space needs signage and a lawful basis.
- **Aim the camera at the door**, not the street or a neighbour's entrance.
- **Do not add face recognition without thinking hard.** It converts "a photo of a visitor" into
  biometric data, which is a special category with a much higher bar.

### Availability and operations

- **The server is a single point of failure** for alerting — though not for the lock, which is
  the right way round.
- **The JSON store has no backup.** One bad write and the history is gone. SQLite plus a nightly
  copy fixes both.
- **No log rotation.** Fastify logs to stdout; something has to catch it.
- **No OTA updates.** Every firmware fix means a USB cable and a screwdriver. `ArduinoOTA` or
  ESP-IDF's OTA with signed images — and note that unsigned OTA is itself an attack surface.
- **Dependencies.** `npm audit` on a schedule, and pin the Arduino core version — a core update
  silently changing `ledcAttach`'s signature is the kind of thing that breaks a lock.

### Input handling

The server validates all of it (JSON schema on every body, a 2 MB image cap, a JPEG magic-number
check, 64-char id limits), which is why there is no injection surface worth listing. Two things
to keep an eye on:

- **The event log is attacker-writable** by anyone with the device key. `reason` is capped at 120
  characters and rendered as plain text in the app, so it cannot inject markup — but an attacker
  with the device key can flood the log and push real events out past the 200-event cap. Per-device
  rate limiting (`@fastify/rate-limit`) is the fix.
- **`structuredClone` on every read** means a route handler cannot corrupt the in-memory document
  by accident. Keep it that way.

---

## Summary: what to do, in order

1. **TLS.** Everything else is theatre until the key is off the wire.
2. **Per-device secrets in NVS + HMAC signing**, then flash encryption and secure boot.
3. **Real accounts** for the app, tokens in `SecureStore`, biometrics on the reset.
4. **Fix the RFID** — UID comparison is not authentication.
5. **Hash the PIN**, make it six digits, add backoff.
6. **Alert on the heartbeat stopping** — the data is already there.
7. **Rate limiting**, log rotation, backups, retention policy.

Items 1–3 are in [NEXT-STEPS.md](NEXT-STEPS.md) with an order and a rough size.
