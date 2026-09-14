# Linking the ESP32-S3 to the ESP32-CAM

The requirement: when somebody fails to get in, photograph them, and get that photo onto the
server attached to the right attempt.

The original plan was *camera sends the image to the ESP32, the ESP32 uploads it*. This document
explains why the implementation does something slightly different, what the alternatives are, and
which one to move to as the system grows.

---

## What is implemented

**The controller triggers the camera; the camera uploads to the server directly.** The image
never touches the door controller.

```
1.  Controller ──POST /api/device/events──▶ Server          "wrong PIN, attempt 2"
2.  Controller ◀──201 { eventId }────────── Server
3.  Controller ──GET /capture?eventId=…&key=…──▶ Camera     (answers 202 immediately)
4.  Camera     ──POST /api/device/events/<eventId>/image──▶ Server   (raw JPEG)
```

Plus a backup path, running at the same time:

```
5.  Camera ──GET /api/device/camera/pending──▶ Server       every 3 s
```

If step 3 never arrives — the camera's DHCP lease moved, the board rebooted, the AP has client
isolation on — the camera finds the waiting event by polling and uploads anyway, a few seconds
later. The two paths de-duplicate on event id, so nothing is uploaded twice.

**The event id is the thread that ties it together.** The server generates it when the attempt is
reported, the controller hands it to the camera, the camera sends it back with the image, and the
app uses it to show the right photo next to the right alert. Without it, matching a photo to an
attempt means guessing by timestamp.

### Timing

| Step | Typical |
|---|---|
| Report the event | 80–150 ms |
| Trigger the camera | 100–200 ms (returns 202 before capturing) |
| Wake, warm up (3 frames), capture SVGA | 600–1200 ms |
| Upload ~60 KB over WiFi | 300–800 ms |
| **Photo visible in the app** | **~2–3 s after the wrong PIN** |

The controller is blocked for only the first two rows — roughly 300 ms — because the camera
answers the trigger before doing any work. That matters: the controller is standing in front of a
person, driving an LCD and a buzzer, in a loop full of blocking `delay()` calls.

---

## The options, and why this one

### Option A — controller triggers, camera uploads ✅ *implemented*

```
Controller ──trigger(eventId)──▶ Camera ──JPEG──▶ Server
```

**For:** the image crosses the network once. The controller never allocates a frame buffer. The
camera is the only board that needs PSRAM. The controller is blocked for ~300 ms, not ~2 s.
Failure of the camera degrades to "event with no photo", which the app already renders properly.

**Against:** the controller needs to know the camera's address, so the camera needs a stable one
(DHCP reservation or static IP). Two devices now hold the server's device key.

### Option B — camera sends the image to the controller, controller uploads ❌ *the original plan*

```
Controller ──trigger──▶ Camera ──JPEG──▶ Controller ──JPEG──▶ Server
```

**Against, and this is the whole story:**

- **The image crosses the WiFi twice.** Same airtime cost, doubled. On a busy 2.4 GHz band that
  is the difference between a 400 ms upload and a stalled one.
- **The controller has to buffer 50–90 KB.** An ESP32-S3 with PSRAM can do it; it is still a
  large allocation on a board that is also driving a servo, an I²C LCD and an SPI card reader.
  Without PSRAM it is marginal.
- **The controller is blocked for the whole capture-plus-upload**, around 2 s, while somebody is
  standing at the door and the LCD has not updated.
- **Two hops, two failure modes.** A failure on the second hop means the camera thinks it
  succeeded and the image is lost in RAM that is about to be freed.
- **No benefit.** The only thing it would buy is the camera not needing the server's address —
  and it needs WiFi and an address for the trigger anyway.

The one situation where B is right: if the camera were on a network segment that could not reach
the server but the controller could. That is not the case here.

### Option C — camera polls the server ✅ *implemented as the backup*

```
Camera ──"anything pending?"──▶ Server        every 3 s
```

**For:** no board needs to know any other board's address. Survives both devices moving around
the network. Works through client isolation, which blocks device-to-device traffic but not
device-to-server.

**Against:** up to 3 s of extra delay before the shutter — by which time the person may have
turned away. A poll every 3 s, forever, for something that happens twice a month.

Which is exactly why it is the backup rather than the primary: A gives the fast shutter, C gives
the reliability, and running both costs one HTTP GET every 3 s.

Set `ENABLE_SERVER_POLLING` to 0 in the camera's `config.h` to turn it off.

### Option D — a physical trigger wire

One GPIO from the controller to the camera's `TRIGGER_PIN`, as in the original Telegram sketch.

**For:** the most reliable trigger there is. No WiFi, no addresses, no DHCP, microsecond latency.
Works when the network is down.

**Against:** a wire between two boards that may be at opposite ends of a door frame, and it
carries no event id — so the camera would have to ask the server which event it is photographing
(that is Option C's endpoint again), or create its own event and leave the app to correlate by
timestamp.

**Worth adding if** the two boards end up in the same enclosure. The best arrangement is then
D for the shutter (instant, offline-proof) and C for the event id. The camera firmware already
has the polling half; adding the GPIO is about ten lines in `loop()`.

### Option E — MQTT broker

Both boards and the server connect to a broker (Mosquitto on the server machine). The controller
publishes `door/events`; the camera subscribes.

**For:** no device needs another device's address — only the broker's. Push latency without
polling. Adding a second door or a second camera is a subscription, not a firmware change. Retained
messages and QoS 1 give delivery guarantees that plain HTTP does not. Genuine bidirectional push,
which would replace the reset-flag polling too.

**Against:** a fourth component to run and keep alive. Authentication becomes broker ACLs.
`PubSubClient` or `AsyncMqttClient` on both boards, plus an MQTT client in the server. For one
door and one camera it is more machinery than the problem needs.

**This is the right next step** once there is more than one door, or when the reset needs to feel
instant rather than "within 2 s". See [NEXT-STEPS.md](NEXT-STEPS.md).

### Option F — one board does everything

Put the keypad, RFID and lock on the ESP32-CAM.

**Against:** the ESP32-CAM has almost no free GPIO once the camera data bus is wired — there is
nowhere to hang a 4×4 keypad (8 pins), an SPI reader (4), an I²C LCD (2) and a servo. And a
camera crash would take the lock with it.

### Summary

| | Latency | Airtime | Controller RAM | Needs peer address | Offline |
|---|---|---|---|---|---|
| **A — push trigger** ✅ | ~300 ms | 1× | none | yes | no |
| B — relay through controller | ~2 s | 2× | 50–90 KB | yes | no |
| **C — camera polls** ✅ | up to 3 s | 1× | none | no | no |
| D — GPIO wire | instant | 1× | none | no (a wire) | shutter only |
| E — MQTT | ~100 ms | 1× | none | broker only | no |
| F — single board | — | — | — | — | — |

---

## Setting it up

### 1. Give the camera a fixed address

The controller has the camera's address compiled in, so it must not move. Either:

- **DHCP reservation** (preferred) — bind the camera's MAC to an address in the router's admin
  page. The MAC is printed on the serial monitor at boot.
- **Static IP** — set `USE_STATIC_IP` to 1 in the camera's `config.h` and fill in the block below
  it. Pick an address outside the router's DHCP pool.

### 2. Point the boards at each other

In `iot-device-code/esp32-main-controller/config.h`:

```c
#define CAMERA_BASE_URL     "http://192.168.1.51"      // the camera
#define SERVER_BASE_URL     "http://192.168.1.50:3000" // the server
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2"
```

In `iot-device-code/esp32-cam-module/config.h`:

```c
#define SERVER_BASE_URL     "http://192.168.1.50:3000" // the same server
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2"  // the same secret
```

`CAMERA_TRIGGER_KEY` is separate from the server's API key on purpose: it stops anyone else on
the WiFi from making the camera take pictures, and it is not worth anything if leaked beyond
that.

### 3. Check the camera on its own

```bash
curl http://192.168.1.51/status
```

```json
{"ok":true,"ip":"192.168.1.51","rssi":-58,"uploadsOk":3,"uploadsFailed":0,"pending":"","freeHeap":214512}
```

Fire a capture by hand — create an event first so there is an id to attach it to:

```bash
# 1. make an event
curl -X POST http://192.168.1.50:3000/api/device/events \
  -H "x-api-key: dev-device-key-8f42c1a9" -H "content-type: application/json" \
  -d '{"type":"test","reason":"Manual camera test"}'

# 2. tell the camera to photograph it
curl "http://192.168.1.51/capture?eventId=evt_…&key=dev-camera-key-5c31d7b2"

# 3. look at the result
curl -o test.jpg "http://192.168.1.50:3000/api/events/evt_…/image?key=dev-mobile-key-3b77e0d5"
```

---

## Image quality notes

**Warm-up frames matter.** The first frame after an idle period is usually green or washed out —
the sensor's auto-exposure and white balance need a few frames to settle. `WARMUP_FRAMES` (3)
grabs and discards that many first. It costs about 200 ms and is the difference between a usable
photo and a coloured rectangle.

**Frame size.** `FRAMESIZE_SVGA` (800×600) at quality 10 gives 50–90 KB and a recognisable face
at door distance. Without PSRAM the firmware drops to VGA automatically. Going above SVGA mostly
buys upload time.

**The flash LED** (`USE_FLASH_LED`, off by default) is genuinely useful in an unlit hallway and
unpleasant indoors. It also tells whoever is at the door that they have been photographed — which
you may want, or may specifically not want.

**Mounting.** Aim for face height at about a metre from the door. The OV2640's field of view is
narrow enough that a camera pointing at chest height photographs a lot of jacket.
