# Deployment and build guide

Getting each of the three pieces out of the development setup and into something you can actually
use: the server on the internet, the firmware on the boards, and the app as an APK on a phone.

- [Part 1 — Hosting the server](#part-1--hosting-the-server)
  - [Read this before choosing Vercel](#read-this-before-choosing-vercel)
  - [Path A — a host with a disk (recommended)](#path-a--a-host-with-a-disk-recommended)
  - [Path B — Vercel](#path-b--vercel)
  - [Firmware changes for HTTPS (both paths)](#firmware-changes-for-https-both-paths)
  - [App changes](#app-changes-both-paths)
- [Part 2 — Flashing the firmware with the Arduino IDE](#part-2--flashing-the-firmware-with-the-arduino-ide)
- [Part 3 — Building the Android APK](#part-3--building-the-android-apk)

---

# Part 1 — Hosting the server

## Read this before choosing Vercel

**Vercel can host this API, but the current server will not work there without changes.** Three
things break, and it is better to know now than after an afternoon of red deployment logs:

1. **The filesystem does not persist.** Vercel functions get a read-only filesystem apart from
   `/tmp`, and `/tmp` is wiped between invocations and not shared across them. `database/db.json`
   and `database/images/` — the entire data layer — vanish. Every event you record disappears
   before the phone can poll for it.
2. **There is no long-lived process.** `initDatabase()` loads the JSON file into a module-level
   variable at startup and every route reads from it. On Vercel there is no startup; each request
   may land on a fresh instance with empty memory.
3. **Vercel is HTTPS-only.** That is a genuine security improvement, but it means both ESP32
   sketches must switch from `HTTPClient` over plain TCP to `WiFiClientSecure`, which is not a
   one-line change. See [below](#firmware-changes-for-https-both-paths).

There is also a cost shape worth seeing in advance. The current poll intervals generate, per month:

| Source | Interval | Requests / month |
|---|---|---|
| Camera polling backup | 3 s | ~864,000 |
| Controller heartbeat | 15 s | ~173,000 |
| App polling (2 h/day of use) | 4 s | ~54,000 |
| **Total** | | **~1.1 million** |

Every one of those is a function invocation on Vercel. On a host with an always-on process they
are just cheap requests against a running server. [Tuning them](#step-6--tune-the-poll-intervals)
gets it down to roughly 65,000, but it is the kind of thing that turns a free tier into a bill.

### So which one?

| | Runs the code as-is | Persistent disk | HTTPS included | Sleeps when idle |
|---|---|---|---|---|
| **Render / Railway / Fly.io** | ✅ | ✅ | ✅ | free tiers do |
| **A £4/month VPS** (Hetzner, DigitalOcean) | ✅ | ✅ | with Caddy | ❌ never |
| **Vercel** | ❌ needs a port | ❌ external storage | ✅ | n/a |
| **Your own machine + Tailscale/Cloudflare Tunnel** | ✅ | ✅ | ✅ | ❌ |

**If the goal is "deployed, with notifications that work away from home, with the least work":
Path A.** The existing server runs unchanged; you add a disk and a start command.

**If you specifically want Vercel** — it is free, the deploy story is genuinely excellent, and
"I deployed it on Vercel" is a reasonable thing to want on a project — Path B is the complete
route, including the code you need to write. It is perhaps two to three hours of work.

Both paths need the same firmware and app changes, covered once at the end.

---

## Path A — a host with a disk (recommended)

Render is used here; Railway and Fly.io are the same shape.

### 1. Push to GitHub

The repository already has the right `.gitignore` files — `node_modules/`, `database/db.json` and
the captured images stay out.

```bash
cd /path/to/door-lock-system
git add .
git commit -m "Door lock system: server, mobile client, firmware"
git push
```

### 2. Create the service

On Render: **New → Web Service**, connect the repository, and set:

| Setting | Value |
|---|---|
| Root directory | `project/server` |
| Build command | `npm install` |
| Start command | `npm start` |
| Instance type | Free is fine to start |

### 3. Environment variables

Set these in the dashboard rather than editing `config.js` — that is the whole point of the
`process.env` fallbacks already in [`src/config.js`](../server/src/config.js):

```
DEVICE_API_KEY  = <a new random 32-char string>
APP_API_KEY     = <a different random 32-char string>
DATABASE_DIR    = /var/data
MAX_EVENTS      = 200
```

Generate the keys properly — do not reuse the `dev-…` literals on a public URL:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

`PORT` is injected by the host and the server already reads it. `HOST` defaults to `0.0.0.0`,
which is what a container needs.

### 4. Add the disk

**Disks → Add Disk**, mount path `/var/data`, 1 GB. That is roughly 10,000 captures at 80 KB,
far more than the 200-event cap will ever hold.

Without this the data survives until the next deploy or restart and then disappears — the same
trap as Vercel, just slower to notice.

### 5. Check it

```bash
curl https://your-service.onrender.com/health

BASE_URL=https://your-service.onrender.com \
DEVICE_API_KEY=<yours> APP_API_KEY=<yours> \
npm run smoke
```

The smoke test takes `BASE_URL` and both keys from the environment, so it works against the
deployed server exactly as it does locally. All 30 assertions should pass.

### A note on free tiers

Free instances sleep after ~15 minutes idle and take 30–60 seconds to wake. For this system that
means the first heartbeat after a quiet night times out. Either accept it (the next heartbeat
succeeds), raise the firmware timeouts as described [below](#4-raise-the-timeouts), or pay for
the smallest always-on tier.

---

## Path B — Vercel

What follows produces a working deployment. The work is: restructure the entry point, replace the
storage layer, and retune the polling.

### Step 1 — Restructure the server into an app factory

Vercel needs an app it can hand requests to, not a process that calls `listen()`.

Split [`src/server.js`](../server/src/server.js) into a builder and a starter. Everything from
`const fastify = Fastify(...)` down to the error handler moves into `buildApp()`:

**`src/app.js`** (new)

```js
import Fastify from 'fastify';
import { config } from './config.js';
import { initDatabase, read } from './lib/db.js';
import deviceRoutes from './routes/device.js';
import appRoutes from './routes/app.js';

export async function buildApp() {
  const fastify = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: config.maxImageBytes,
  });

  for (const mime of ['image/jpeg', 'application/octet-stream']) {
    fastify.addContentTypeParser(mime, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }

  fastify.get('/health', async () => {
    const { lock } = await read();          // note: now awaited, see Step 2
    return { ok: true, service: 'door-lock-server', controllerLastSeenAt: lock.lastSeenAt };
  });

  await initDatabase(fastify.log);
  await fastify.register(deviceRoutes, { prefix: '/api/device' });
  await fastify.register(appRoutes, { prefix: '/api' });

  // ...the same setNotFoundHandler and setErrorHandler as before...

  return fastify;
}
```

**`src/server.js`** becomes just the local entry point — `buildApp()` then `listen()`. Keep it:
it is how you run the server on your machine, and how `npm run smoke` and `npm run simulate`
still work.

**`api/index.js`** (new, at `project/server/api/index.js`) is what Vercel actually runs:

```js
import { buildApp } from '../src/app.js';

// Built once per container and reused across invocations on the same instance.
let appPromise;

export default async function handler(req, res) {
  appPromise ??= buildApp().then(async (app) => {
    await app.ready();
    return app;
  });

  const app = await appPromise;
  app.server.emit('request', req, res);
}
```

**`vercel.json`** (at `project/server/vercel.json`):

```json
{
  "rewrites": [{ "source": "/(.*)", "destination": "/api" }]
}
```

The rewrite sends every path to the one function; Fastify then does its own routing. If routes
come back 404 after deploying, log `req.url` at the top of the handler — that tells you
immediately whether the rewrite preserved the original path or collapsed it to `/api`.

### Step 2 — Replace the storage layer

This is the real work. Two kinds of data need two kinds of storage:

| Data | Now | On Vercel |
|---|---|---|
| The JSON document (lock state, security flags, event list) | `database/db.json` | A Redis or Postgres store, provisioned from the **Storage** tab in the Vercel dashboard. Upstash Redis is the usual pick and is HTTP-based, which suits serverless. |
| The JPEGs | `database/images/*.jpg` | **Vercel Blob** — object storage, made for exactly this |

Everything that touches storage lives in [`src/lib/db.js`](../server/src/lib/db.js), so this is
one file plus the call sites.

```bash
npm install @vercel/blob @upstash/redis
```

**The shape of the replacement:**

```js
import { Redis } from '@upstash/redis';
import { put, del } from '@vercel/blob';

const redis = Redis.fromEnv();          // reads the env vars Vercel injects
const DOC_KEY = 'doorlock:document';

export async function read() {
  return (await redis.get(DOC_KEY)) ?? emptyDocument();
}

export async function update(mutator) {
  const document = await read();
  const result = await mutator(document);
  await redis.set(DOC_KEY, document);
  return result;
}

export async function saveImage(eventId, buffer) {
  const { url } = await put(`captures/${eventId}.jpg`, buffer, {
    access: 'public',               // see the note below
    contentType: 'image/jpeg',
  });
  return url;                       // store the URL, not a filename
}
```

**Four consequences you have to follow through:**

1. **`read()` becomes async.** It is called in eight places — four in
   [`routes/app.js`](../server/src/routes/app.js), three in
   [`routes/device.js`](../server/src/routes/device.js), one in the `/health` route. Each needs an
   `await` and its handler is already `async`, so it is eight one-word edits.

2. **`event.imageFile` becomes a URL, not a filename.** The image route currently streams from
   disk with `fs.createReadStream`. It becomes a redirect:

   ```js
   return reply.redirect(event.imageFile);
   ```

   The app's `<Image>` follows redirects without any change. If you want the API key to keep
   guarding the image, use `access: 'public'` with an unguessable blob path (the event id already
   contains 8 random hex characters) and accept that the URL itself is the secret — or fetch the
   blob server-side and pipe it, which costs bandwidth twice.

3. **`pruneEvents()` must delete blobs**, not files: `await del(event.imageFile)`.

4. **The write lock is gone.** The current `update()` serialises mutations through one promise
   chain *within a single process*. Across serverless invocations there is no such thing: two
   requests arriving together both read the document, both mutate their own copy, and the second
   write wins. With a heartbeat every 60 s and events measured in minutes apart, collisions are
   unlikely — but "unlikely" is not "never", and the failure mode is a silently lost event.

   The proper fix is to stop storing one big document: keep `lock` and `security` as their own
   keys, and push events onto a Redis list (`LPUSH` + `LTRIM` for the 200-event cap) so each write
   is a single atomic operation with nothing to read-modify-write. That is a better data model
   than the JSON blob anyway, and this is the moment to do it.

### Step 3 — Deploy

```bash
npm install -g vercel
cd project/server
vercel          # first run: links the project, asks a few questions
vercel --prod
```

Set the root directory to `project/server` when it asks, or in **Project Settings → General**.

### Step 4 — Environment variables

**Project Settings → Environment Variables**, for Production:

```
DEVICE_API_KEY = <new random string>
APP_API_KEY    = <different random string>
```

The Redis and Blob variables (`UPSTASH_REDIS_REST_URL`, `BLOB_READ_WRITE_TOKEN`, and friends) are
injected automatically when you create those stores from the dashboard and connect them to the
project — you do not set them by hand.

Redeploy after changing environment variables; they are baked in at build time.

### Step 5 — Verify

```bash
curl https://your-project.vercel.app/health

BASE_URL=https://your-project.vercel.app \
DEVICE_API_KEY=<yours> APP_API_KEY=<yours> \
npm run smoke
```

**Test the image upload first and specifically.** It is the part most likely to need fiddling:
Vercel's Node runtime may consume or re-parse the request body before Fastify's content-type
parser sees it, and our upload is a raw binary body rather than JSON. The smoke test covers it
(`JPEG upload accepted`, `image bytes match what was uploaded`), so if those two pass you are
clear. If they do not, log `typeof request.body` inside the upload handler — that will tell you
whether the body arrived as a Buffer, a string, or already gone.

### Step 6 — Tune the poll intervals

On serverless, polling costs money. Change these before you deploy, not after:

**`iot-device-code/esp32-cam-module/config.h`**

```c
#define ENABLE_SERVER_POLLING  0     // was 1
```

This is the big one — 864,000 invocations a month, gone. The push trigger from the controller
still works and stays entirely on your LAN, where it costs nothing. You lose the backup path for
when the controller cannot reach the camera; with both boards on the same fixed network that is
a reasonable trade.

**`iot-device-code/esp32-main-controller/config.h`**

```c
#define HEARTBEAT_INTERVAL_MS   60000UL   // was 15000
#define RESET_POLL_INTERVAL_MS   3000UL   // was 2000 - only runs during an alarm
```

If you raise the heartbeat past 60 s, also raise the server's online threshold — `/api/status`
computes `online` as "seen within 60 seconds", in [`routes/app.js`](../server/src/routes/app.js).
Otherwise the app will show the door unit as offline between heartbeats.

**`mobile-client/src/config.js`**

```js
export const POLL_INTERVAL_MS = 10000;   // was 4000
```

Ten seconds is still a responsive alert, and it is where real push notifications would make the
polling interval irrelevant — see [MOBILE-APP.md](MOBILE-APP.md#making-it-real-push-notifications).

---

## Firmware changes for HTTPS (both paths)

Any hosted server is HTTPS. `HTTPClient` over plain `WiFiClient` will not talk to it.

### 1. Include the secure client

Both sketches, at the top:

```cpp
#include <WiFiClientSecure.h>
```

### 2. Change every request to go through it

In the controller's `backendRequest()` and `triggerCamera()`, and the camera's `uploadCapture()`
and `pollServerForWork()`, the pattern changes from:

```cpp
HTTPClient http;
http.begin(url);
```

to:

```cpp
WiFiClientSecure client;
client.setCACert(ROOT_CA);        // see below
HTTPClient http;
http.begin(client, url);
```

**Leave the camera trigger alone.** Controller → camera is device-to-device on your LAN; it has
no certificate and does not need one. Only the calls to the hosted server change.

### 3. The root certificate

The honest options, in order of how much they actually protect you:

**Pin the root CA (correct).** Fetch the root of your host's chain:

```bash
openssl s_client -showcerts -connect your-project.vercel.app:443 </dev/null
```

Take the **last** certificate in the output — the root — and paste it into the sketch:

```cpp
static const char ROOT_CA[] PROGMEM = R"(-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
...
-----END CERTIFICATE-----)";
```

Vercel and Render both use Let's Encrypt, so this will almost certainly be **ISRG Root X1** —
but fetch it rather than trusting that sentence, and note the expiry date somewhere, because the
day it rolls over your door unit stops reporting and the symptom looks nothing like a certificate
problem.

**`client.setInsecure()` (the shortcut).** Skips certificate validation entirely. The traffic is
still encrypted, so it stops a passer-by on your WiFi reading the API key off the wire — which is
a real improvement over today's plain HTTP. What it does not stop is an attacker who can redirect
your DNS or sit in the path, because the board will happily talk to anyone presenting any
certificate.

If you are up against a deadline, `setInsecure()` and a note in your report that says exactly
this is a defensible engineering decision. Shipping it to a real door is not. The example sketch
in `resources/camera-module-example-code.md` uses it, which is where the habit comes from.

### 4. Raise the timeouts

TLS handshakes and cold starts are both slow. In both `config.h` files:

```c
#define HTTP_CONNECT_TIMEOUT_MS   8000     // was 3000 / 4000
#define HTTP_RESPONSE_TIMEOUT_MS  15000    // was 5000 / 10000
```

A first TLS handshake costs 200–500 ms, and a free-tier instance waking from sleep can take 30
seconds or more. The old 3-second connect timeout will fail every time on a cold host.

### 5. Watch the heap

TLS costs an ESP32 roughly 30–50 KB of heap per connection. The controller is comfortable. **The
camera is the one to watch** — it is holding a 50–90 KB frame buffer at the same moment it opens
a TLS connection to upload it. If uploads start failing after the switch to HTTPS:

- drop `CAPTURE_FRAME_SIZE` to `FRAMESIZE_VGA`,
- raise `CAPTURE_JPEG_QUALITY` to 12–15 (higher number, smaller file),
- print `ESP.getFreeHeap()` before and after `http.begin()` to confirm that is what is happening.

### 6. Update the URLs

```c
#define SERVER_BASE_URL  "https://your-project.vercel.app"   // https, no port, no trailing slash
```

No `:3000` — the host serves on 443.

---

## App changes (both paths)

**`mobile-client/src/config.js`**

```js
export const API_BASE_URL = 'https://your-project.vercel.app';
export const API_KEY = '<the new APP_API_KEY>';
```

**`mobile-client/app.json`** — the cleartext exemptions exist only because the prototype speaks
HTTP. Once the server is HTTPS, delete them:

```jsonc
"ios": {
  "infoPlist": {
    // delete the whole NSAppTransportSecurity block
    // keep NSLocalNetworkUsageDescription only if the app still talks to LAN addresses
  }
},
"android": {
  // delete "usesCleartextTraffic": true
}
```

Leaving them in is not fatal, but it tells Android and iOS to permit unencrypted traffic that the
app no longer makes — and on iOS it is the kind of thing App Store review asks about.

The payoff for all of this: **the app now works over mobile data**, from anywhere, instead of only
on your home WiFi. That is the actual reason to host the server rather than run it on a laptop.

---

# Part 2 — Flashing the firmware with the Arduino IDE

## 1. Install the IDE

Download **Arduino IDE 2.x** from [arduino.cc/en/software](https://www.arduino.cc/en/software).
The 1.8.x legacy IDE works too, but the menu paths below are for 2.x.

## 2. Install the USB driver (Windows)

Most ESP32 boards need one, and without it no port appears in the IDE — this is the single most
common "it doesn't work" at this stage.

Check **Device Manager → Ports (COM & LPT)** with the board plugged in:

| What you see | Driver |
|---|---|
| `Silicon Labs CP210x` | Already installed |
| `USB-SERIAL CH340` | Already installed |
| An unknown device, or nothing appears | Install [CP210x](https://www.silabs.com/developers/usb-to-uart-bridge-vcp-drivers) or [CH340](https://www.wch-ic.com/downloads/CH341SER_EXE.html) — check the chip marking next to the USB port on the board |

Native-USB ESP32-S3 boards often enumerate without any driver at all.

## 3. Add ESP32 board support

1. **File → Preferences**
2. In **Additional boards manager URLs**, paste:
   ```
   https://espressif.github.io/arduino-esp32/package_esp32_index.json
   ```
3. **OK**, then **Tools → Board → Boards Manager**
4. Search `esp32`, choose **esp32 by Espressif Systems**, and install a **3.x** version

> **The version matters.** The controller uses `ledcAttach(pin, freq, bits)`, which is the 3.x
> API. On 2.x it was `ledcSetup()` + `ledcAttachPin()`, and the buzzer code will not compile.
> If you hit that error, this is why. Note the version you installed in your report — a core
> update silently changing an API is exactly the kind of thing that breaks a working lock.

This download is around 1 GB and takes a while.

## 4. Install the libraries

**Tools → Manage Libraries**, then search for and install each:

| Library | Author | Needed by |
|---|---|---|
| `MFRC522` | GithubCommunity | controller |
| `LiquidCrystal I2C` | Frank de Brabander | controller |
| `Keypad` | Mark Stanley, Alexander Brevig | controller |
| `ESP32Servo` | Kevin Harrington | controller |

`WiFi`, `HTTPClient`, `WiFiClientSecure`, `WebServer` and `esp_camera` come with the ESP32 core —
nothing to install for those.

The camera sketch needs **no** libraries beyond the core. If you are adapting the old Telegram
sketch you can now remove `UniversalTelegramBot` and `ArduinoJson`.

## 5. Open the sketches

Each sketch is a folder containing an `.ino` with the **same name as the folder** plus a
`config.h`. The Arduino IDE requires that naming, and both are already correct:

```
iot-device-code/
├── esp32-main-controller/
│   ├── esp32-main-controller.ino
│   └── config.h
└── esp32-cam-module/
    ├── esp32-cam-module.ino
    └── config.h
```

**File → Open**, navigate to `project/iot-device-code/esp32-main-controller/`, select
`esp32-main-controller.ino`.

You can open them where they are — there is no need to copy them into your Arduino sketchbook.
If you do copy them, copy **the whole folder**, not just the `.ino`, or the build fails on a
missing `config.h`.

## 6. Edit config.h

`config.h` appears as a **second tab** along the top of the editor window, next to the `.ino`.
Click it. That is the only file you need to change.

Everything in the sketch reads from it, so you never edit the `.ino` for a normal setup.

### Controller — `esp32-main-controller/config.h`

```c
#define WIFI_SSID      "YourNetwork"
#define WIFI_PASSWORD  "YourPassword"

#define SERVER_BASE_URL  "http://192.168.1.50:3000"   // or your https:// host
#define DEVICE_API_KEY   "dev-device-key-8f42c1a9"    // must match the server

#define CAMERA_BASE_URL     "http://192.168.1.51"     // the camera's address
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2" // must match the camera

#define USE_SERVO_ACTUATOR  1    // 1 = servo, 0 = relay + 12 V solenoid
```

### Camera — `esp32-cam-module/config.h`

```c
#define WIFI_SSID      "YourNetwork"      // the same network
#define WIFI_PASSWORD  "YourPassword"

#define SERVER_BASE_URL  "http://192.168.1.50:3000"   // the same server
#define DEVICE_API_KEY   "dev-device-key-8f42c1a9"    // the same key
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2" // the same secret as above
```

**Flash the camera first.** It prints its IP address on the serial monitor at boot, and that is
what goes into the controller's `CAMERA_BASE_URL`.

Three strings must match across files, and a mismatch is a 401 rather than an obvious error:

| | Appears in |
|---|---|
| `DEVICE_API_KEY` | both `config.h` files **and** `server/src/config.js` |
| `CAMERA_TRIGGER_KEY` | both `config.h` files |
| `APP_API_KEY` | `mobile-client/src/config.js` **and** `server/src/config.js` |

## 7. Select the board and upload — ESP32-S3 controller

**Tools →**

| Setting | Value |
|---|---|
| Board | **ESP32S3 Dev Module** (under `esp32`) |
| Port | Whatever COM port appeared |
| USB CDC On Boot | **Enabled** ← without this the serial monitor stays blank |
| Flash Size | 4MB (or as fitted) |
| PSRAM | as fitted on your board |

Then **Sketch → Upload** (or the arrow icon).

Open **Tools → Serial Monitor**, set the baud rate to **115200**, and you should see:

```
WiFi connecting....
WiFi connected, IP: 192.168.1.52
System Ready
```

## 8. Select the board and upload — ESP32-CAM

The camera is genuinely awkward to flash, and none of it is your code's fault.

**Tools →**

| Setting | Value |
|---|---|
| Board | **AI Thinker ESP32-CAM** |
| Partition Scheme | **Huge APP (3MB No OTA/1MB SPIFFS)** ← the default is too small; the sketch will not fit |
| PSRAM | **Enabled** |

**Wiring to an FTDI/USB-TTL adapter** (the ESP32-CAM has no USB port of its own):

| FTDI | ESP32-CAM |
|---|---|
| 5V | 5V |
| GND | GND |
| TX | U0R |
| RX | U0T |
| — | **GPIO0 → GND** (only while flashing) |

Set the FTDI jumper to **5V**, not 3.3V. At 3.3 V the board browns out the moment WiFi starts.

**The upload dance:**

1. Connect **GPIO0 to GND** (a jumper wire between those two pins)
2. Power on / press the reset button on the back
3. **Upload** in the IDE
4. When it finishes: **remove the GPIO0 jumper**
5. Press reset again — the sketch now runs

Serial monitor at **115200**:

```
Camera ready
WiFi connected, IP: 192.168.1.51
Put this address in the controller's CAMERA_BASE_URL
Trigger endpoint listening on port 80
```

Copy that IP into the controller's `config.h` and reflash the controller.

## 9. Confirm it all works

From a computer on the same WiFi:

```bash
curl http://192.168.1.51/status
```

Then enter a wrong PIN on the keypad and watch three places at once — the server log, the camera's
serial monitor, and your phone. The expected sequence and a troubleshooting table are in
[`iot-device-code/README.md`](../iot-device-code/README.md#bringing-it-up).

## Common Arduino problems

| Symptom | Cause |
|---|---|
| No port in **Tools → Port** | USB driver not installed, or a charge-only USB cable. Charge-only cables are very common and look identical |
| `ledcAttach was not declared` | ESP32 core 2.x installed; you need 3.x |
| `config.h: No such file or directory` | You copied the `.ino` without its folder |
| `Sketch too big` (camera) | Partition Scheme is not set to Huge APP |
| `Failed to connect to ESP32: Timed out waiting for packet header` | GPIO0 is not grounded (camera), or hold BOOT while the upload starts (some boards) |
| Serial monitor blank or garbage | Baud is not 115200, or **USB CDC On Boot** is disabled on the S3 |
| Camera reboots repeatedly during WiFi | Power supply too weak — it pulls ~300 mA in bursts. Use 5 V from a proper supply, not a laptop port through a thin cable |
| Uploads fine, then `Brownout detector was triggered` | Same cause as above |

---

# Part 3 — Building the Android APK

Expo Go is for development. For an APK you can install and keep, you need a build.

> **Set `API_BASE_URL` before you build.** It is compiled into the bundle. An APK built while
> `config.js` points at `192.168.1.50` will only ever work on that network, no matter where you
> later deploy the server.

## Which method

| | Needs | Time | Output |
|---|---|---|---|
| **A — EAS Build (cloud)** | An Expo account | ~15 min, mostly queue | Signed APK, downloadable link |
| **B — Local Gradle** | Android Studio + JDK, ~10 GB | ~30 min first time, ~2 min after | APK on your disk |

**Use A** unless you have Android Studio already or you cannot use a cloud service. It is far less
setup and it handles signing for you.

## Method A — EAS Build

### 1. Install and log in

```bash
npm install -g eas-cli
eas login          # create a free account at expo.dev first
```

### 2. Configure

```bash
cd project/mobile-client
eas build:configure
```

This creates `eas.json` and adds a project id to `app.json`.

### 3. Ask for an APK, not an AAB

**This is the step people miss.** EAS defaults to `.aab` (the Play Store format), which you cannot
sideload onto a phone. Edit `eas.json` so the `preview` profile builds an APK:

```jsonc
{
  "build": {
    "preview": {
      "distribution": "internal",
      "android": {
        "buildType": "apk"        // <- without this you get an .aab
      }
    },
    "production": {
      "android": { "buildType": "app-bundle" }
    }
  }
}
```

### 4. Build

```bash
eas build --platform android --profile preview
```

It uploads the project, queues, and builds in the cloud. When it finishes you get a URL — open it
on the phone and install directly, or download the APK and transfer it.

The first build generates and stores a signing keystore for you. Keep the project on the same
Expo account: a different keystore means Android treats it as a different app and refuses to
install over the old one.

### Building locally with the EAS config

If you have the Android toolchain and just want EAS's configuration handling:

```bash
eas build --platform android --profile preview --local
```

## Method B — Local Gradle build

### 1. Install the toolchain

- **Android Studio** from [developer.android.com/studio](https://developer.android.com/studio)
- During setup, let it install the **Android SDK** and **SDK Platform-Tools**
- Use the **JDK bundled with Android Studio** rather than installing one separately — it is
  matched to the Gradle version the build expects, which saves a class of confusing errors

Set `ANDROID_HOME` (Windows, PowerShell, as your user):

```powershell
[Environment]::SetEnvironmentVariable('ANDROID_HOME', "$env:LOCALAPPDATA\Android\Sdk", 'User')
```

Restart the terminal afterwards.

### 2. Generate the native project

```bash
cd project/mobile-client
npx expo prebuild --platform android
```

This creates an `android/` directory from `app.json` — package name, icons, permissions, the
notification colour, all of it. It is generated output: do not hand-edit it, change `app.json` and
re-run with `--clean`.

### 3. Build

For sideloading onto your own phone, a debug build is signed automatically and installs fine:

```bash
cd android
./gradlew assembleDebug            # Windows: .\gradlew.bat assembleDebug
```

The APK lands at:

```
android/app/build/outputs/apk/debug/app-debug.apk
```

For a release build you need your own keystore:

```bash
keytool -genkeypair -v -storetype PKCS12 -keystore door-lock.keystore \
  -alias door-lock -keyalg RSA -keysize 2048 -validity 10000
```

Put it in `android/app/`, add the credentials to `android/gradle.properties`, reference them in
`android/app/build.gradle` under `signingConfigs`, then:

```bash
./gradlew assembleRelease
```

**Back that keystore up.** Losing it means you can never ship an update to the same app identity.

### 4. Install

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Or copy the APK to the phone and open it — you will need to allow **Install unknown apps** for
whichever app you opened it from.

## What changes in a standalone build

| | Expo Go | Standalone APK |
|---|---|---|
| Local notifications | ✅ | ✅ works the same |
| The Android notification channel | ✅ | ✅ created from `app.json` |
| Remote push notifications | ❌ | needs FCM configuration |
| Reload on save | ✅ | ❌ rebuild to change anything |

The app only uses **local** notifications, so it behaves identically as an APK — nothing to
reconfigure. If you later add real push
([MOBILE-APP.md](MOBILE-APP.md#making-it-real-push-notifications)), that is when you need an FCM
service account, and it is also the point at which Expo Go stops being usable for testing.

## APK troubleshooting

| Symptom | Cause |
|---|---|
| "App not installed" | An older build with a different signing key is installed. Uninstall it first |
| Installs, but shows "Cannot reach the server" | `API_BASE_URL` was wrong when you built. It is baked in — rebuild |
| Works on WiFi, not on mobile data | The server is on a LAN address. That is Part 1 |
| No notifications | Notification permission was denied at first launch. Settings → Apps → Door Lock → Notifications |
| `SDK location not found` | `ANDROID_HOME` is not set, or the terminal predates setting it |
| Gradle fails on a JDK version | Use Android Studio's bundled JDK — **File → Settings → Build Tools → Gradle → Gradle JDK** |
| `eas build` produced an `.aab` | `buildType: "apk"` is missing from the profile in `eas.json` |

---

## A deployment checklist

Before you call it deployed:

- [ ] New random API keys, not the `dev-…` defaults, set as environment variables
- [ ] The server is HTTPS and `/health` responds from outside your network
- [ ] `npm run smoke` passes against the deployed URL — all 30
- [ ] Data survives a redeploy (a persistent disk, or external storage)
- [ ] Both `config.h` files point at the deployed URL, with matching keys
- [ ] Firmware timeouts raised for TLS and cold starts
- [ ] Poll intervals tuned if you are on serverless
- [ ] The APK was built **after** `API_BASE_URL` was set to the deployed URL
- [ ] Tested end to end on mobile data with WiFi off on the phone
- [ ] The old `dev-…` keys are gone from anything you are submitting or pushing
