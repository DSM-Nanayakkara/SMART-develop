# Password-Based Door Lock System with RFID Integration

Two-factor physical access control — a 4-digit PIN **and** an authorised RFID card — with a
backend and a phone app bolted on so that a failed attempt is not just a buzzer nobody hears.

When somebody fails to get in, the door unit reports it to a server, a camera photographs
whoever is standing there, and the phone raises a notification. Tapping it shows the photo.
A button in the app clears the alarm.

```
project/
├── server/            Fastify API + JSON file store + captured images
├── mobile-client/     Expo (React Native) app
├── iot-device-code/   ESP32-S3 controller firmware + ESP32-CAM firmware
└── docs/              Architecture, API reference, security analysis, roadmap
```

---

## What it does

| | |
|---|---|
| **Access control** | Ultrasonic sensor wakes the system, 4×4 keypad takes the PIN, RC522 reads the card. Both must pass. |
| **Lockout** | Three failed attempts and the buzzer sounds continuously. |
| **Reporting** | Every failed attempt is POSTed to the server with its reason and attempt count. |
| **Capture** | The controller tells the ESP32-CAM which event to photograph; the camera uploads the JPEG straight to the server. |
| **Notification** | The app polls the server and raises a local notification: *"Somebody attempted and failed"*. |
| **Evidence** | Tapping the notification opens the photo, the time, the reason and the attempt count. |
| **Reset** | A button in the app clears the alert; the door unit picks that up within about two seconds and silences the buzzer. |

The door works with the network down. Every network call in the firmware is best-effort: if the
server is unreachable the lock still locks, the alarm still sounds, and the three-strike lockout
still needs clearing — just with a power cycle instead of a phone.

---

## Quick start

You need Node 20+ and a phone with [Expo Go](https://expo.dev/go) installed. The phone, the
server machine and both ESP32 boards must all be on the same WiFi network.

### 1. Server

```bash
cd server
npm install
npm start
```

It prints the LAN addresses it is reachable on:

```
http://192.168.1.50:3000   <- put this address in the app and the firmware
```

Check it works, and keep this handy for debugging:

```bash
npm run smoke       # 30 assertions across the whole API
```

### 2. Mobile app

Edit [`mobile-client/src/config.js`](mobile-client/src/config.js) and set `API_BASE_URL` to the
address the server printed. Then:

```bash
cd mobile-client
npm install
npm start           # scan the QR code with Expo Go
```

### 3. Try it without any hardware

In a third terminal:

```bash
cd server
npm run simulate
```

Press ENTER to fire a failed attempt. The notification should appear on your phone within a few
seconds, with a photo attached. Press ENTER three times to trigger the lockout, then use
**Reset alert** in the app — the simulator prints that it received the reset and acknowledged it.

Use a real photo instead of the placeholder image with `npm run simulate -- --image face.jpg`.

### 4. The boards

Set the WiFi credentials, the server address and the camera address in the two `config.h` files,
then flash both sketches. Full instructions, including the pin map and the flashing quirks of the
ESP32-CAM, are in [`iot-device-code/README.md`](iot-device-code/README.md).

---

## How the pieces talk

```
   ┌──────────────────┐   1. POST /api/device/events      ┌──────────────────┐
   │  ESP32-S3 UNO    │──────────────────────────────────▶│                  │
   │  (door control)  │◀──── { eventId }                  │                  │
   │                  │                                   │   Fastify        │
   │  keypad, RFID,   │   2. GET /capture?eventId=…       │   server         │
   │  reed, buzzer,   │───────────────┐                   │                  │
   │  lock actuator   │               │                   │   database/      │
   └──────────────────┘               ▼                   │     db.json      │
            ▲                ┌──────────────────┐         │     images/      │
            │                │   ESP32-CAM      │         │                  │
            │                │                  │────────▶│                  │
            │                └──────────────────┘  3. POST│  …/image (JPEG)  │
            │                                              └──────────────────┘
            │  5. reset picked up on                                 ▲
            │     the next heartbeat                                 │ 4. poll /api/status
            │                                              ┌──────────────────┐
            └──────────────────────────────────────────────│   Expo app       │
                                                           │   notification   │
                                                           │   + photo        │
                                                           └──────────────────┘
```

The image never passes through the door controller — it goes from the camera to the server
directly. The controller only hands over an event id. The reasoning, and the alternatives that
were considered, are in [`docs/CAMERA-INTEGRATION.md`](docs/CAMERA-INTEGRATION.md).

Nothing pushes *to* the door unit. The phone's reset request is left on the server and collected
by the controller on its next heartbeat, because the controller sits on a DHCP address behind a
home router and nothing outside the LAN can open a connection to it.

---

## Documentation

| Document | What is in it |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, message flows, the state model, and why each design decision went the way it did |
| [docs/API.md](docs/API.md) | Every endpoint, with `curl` examples |
| [docs/CAMERA-INTEGRATION.md](docs/CAMERA-INTEGRATION.md) | How the ESP32 and the camera are linked, the five options considered, and which to move to next |
| [docs/SECURITY.md](docs/SECURITY.md) | What the current authentication actually protects against, the threat model, **how to authenticate properly**, and the other security concerns this system has |
| [docs/MOBILE-APP.md](docs/MOBILE-APP.md) | App structure, and the honest limits of the notification approach |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Hosting the server (including what Vercel costs you), flashing the boards with the Arduino IDE, and building the APK |
| [docs/NEXT-STEPS.md](docs/NEXT-STEPS.md) | What to build next, in order |
| [server/README.md](server/README.md) | Running and debugging the server |
| [mobile-client/README.md](mobile-client/README.md) | Running the app |
| [iot-device-code/README.md](iot-device-code/README.md) | Pin map, libraries, flashing, config checklist |

---

## Status

This is a working prototype, not a product. The parts that are deliberately unfinished are
listed honestly in [docs/SECURITY.md](docs/SECURITY.md) and [docs/NEXT-STEPS.md](docs/NEXT-STEPS.md).
The headline ones:

- **Authentication is a hardcoded shared key** compiled into the firmware and bundled into the
  app. It stops a stranger on the WiFi from poking the API; it stops nothing else.
- **Traffic is plain HTTP.** Anybody on the same network can read the key and the photos.
- **Notifications only arrive while the app is open**, because they are local notifications
  raised by the app's own polling rather than real push messages.
- **The JSON file store** is fine for a few hundred events on a bench and wrong for anything more.

None of these are hard to fix, and each has a concrete plan written up rather than a to-do.
